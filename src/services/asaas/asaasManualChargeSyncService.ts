import { pool } from "../../database/database.js";

type LocalCharge = {
  id: string;
  provider: "ASAAS";
  status: string;
  asaas_payment_id: string | null;
  amount: string;
  due_date: string;
  customer_id: string | null;
};

type AsaasPayment = {
  id: string;
  customer: string;
  value: number;
  dueDate: string;
  status: string;
  externalReference?: string | null;
  subscription?: string | null;
  checkoutSession?: string | null;
  invoiceUrl?: string | null;
};

export type ManualChargeSyncResult = {
  chargeId: string;
  status: string;
  asaasStatus: string;
  changed: boolean;
  requiresReview: boolean;
  reason?: string;
};

export class ManualChargeSyncError extends Error {
  constructor(
    message: string,
    public readonly httpStatus: number,
  ) {
    super(message);
  }
}

function moneyInCents(value: string | number): number | null {
  const normalized = String(value);

  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
    return null;
  }

  const [whole, fraction = ""] = normalized.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));

  return Number.isSafeInteger(cents) ? cents : null;
}

function mapStatus(status: string): "PENDING" | "OVERDUE" | "PAID" | "CANCELED" | null {
  switch (status) {
    case "PENDING":
      return "PENDING";
    case "OVERDUE":
      return "OVERDUE";
    case "CONFIRMED":
    case "RECEIVED":
    case "RECEIVED_IN_CASH":
      return "PAID";
    case "DELETED":
      return "CANCELED";
    default:
      // REFUNDED, CHARGEBACK, PARTIALLY_REFUNDED etc.
      // requerem revisão em vez de registrar pagamento indevido.
      return null;
  }
}

/**
 * Sincroniza UMA cobrança avulsa já criada no Asaas.
 * Não cria cobranças, não altera assinaturas e não muda restaurantes.
 * Exclusivo para Sandbox durante a homologação.
 */
export async function syncAdminAsaasManualChargeById(
  chargeId: string,
): Promise<ManualChargeSyncResult> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new ManualChargeSyncError("Somente Sandbox nesta etapa", 403);
  }

  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(chargeId)) {
    throw new ManualChargeSyncError("ID de cobrança inválido", 400);
  }

  const apiKey = process.env.ASAAS_API_KEY;
  if (!apiKey) {
    throw new ManualChargeSyncError("ASAAS_API_KEY não configurada", 503);
  }

  const localQuery = await pool.query<LocalCharge>(
    `
    SELECT
      c.id,
      c.provider,
      c.status,
      c.asaas_payment_id,
      c.amount::text AS amount,
      c.due_date::text AS due_date,
      (
        SELECT s.asaas_customer_id
        FROM asaas_checkout_sessions s
        WHERE s.restaurant_id = c.restaurant_id
          AND s.owner_user_id = r.owner_user_id
          AND s.status = 'PAID'
          AND s.asaas_customer_id IS NOT NULL
        ORDER BY s.created_at DESC
        LIMIT 1
      ) AS customer_id
    FROM admin_manual_charges c
    JOIN restaurants r ON r.id = c.restaurant_id
    WHERE c.id = $1 AND c.provider = 'ASAAS'
    `,
    [chargeId],
  );

  const local = localQuery.rows[0];
  if (!local) {
    throw new ManualChargeSyncError("Cobrança avulsa não encontrada", 404);
  }

  if (!local.asaas_payment_id) {
    throw new ManualChargeSyncError(
      "Sem ID do Asaas. Reconciliar pelo externalReference antes de nova tentativa.",
      409,
    );
  }

  const response = await fetch(
    `https://api-sandbox.asaas.com/v3/payments/${encodeURIComponent(local.asaas_payment_id)}`,
    {
      headers: {
        access_token: apiKey,
        Accept: "application/json",
        "User-Agent": "Serviu API",
      },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) {
    throw new ManualChargeSyncError(
      `Falha na consulta do Asaas: HTTP ${response.status}`,
      502,
    );
  }

  const payment = (await response.json()) as AsaasPayment;

  if (
    payment.id !== local.asaas_payment_id ||
    payment.externalReference !== local.id ||
    payment.customer !== local.customer_id ||
    payment.subscription ||
    payment.checkoutSession ||
    payment.dueDate !== local.due_date ||
    moneyInCents(payment.value) !== moneyInCents(local.amount)
  ) {
    throw new ManualChargeSyncError(
      "Inconsistência entre a cobrança local e o Asaas; revisão necessária",
      409,
    );
  }

  const mappedStatus = mapStatus(payment.status);
  if (!mappedStatus) {
    return {
      chargeId,
      status: local.status,
      asaasStatus: payment.status,
      changed: false,
      requiresReview: true,
      reason: "Status do Asaas requer análise (ex.: estorno ou chargeback)",
    };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const locked = await client.query<Pick<LocalCharge, "status" | "asaas_payment_id">>(
      `
      SELECT status, asaas_payment_id
      FROM admin_manual_charges
      WHERE id = $1 AND provider = 'ASAAS'
      FOR UPDATE
      `,
      [chargeId],
    );

    const current = locked.rows[0];
    if (!current || current.asaas_payment_id !== payment.id) {
      throw new ManualChargeSyncError("Vínculo da cobrança mudou", 409);
    }

    if (
      (current.status === "PAID" && mappedStatus !== "PAID") ||
      (current.status === "CANCELED" && mappedStatus !== "CANCELED")
    ) {
      await client.query("ROLLBACK");
      return {
        chargeId,
        status: current.status,
        asaasStatus: payment.status,
        changed: false,
        requiresReview: true,
        reason: "Mudança de estado financeiro sensível; revisão necessária",
      };
    }

    await client.query(
      `
      UPDATE admin_manual_charges
      SET
        status = $2::varchar(20),
        asaas_invoice_url = COALESCE($3::text, asaas_invoice_url),
        paid_at = CASE
          WHEN $2::varchar(20) = 'PAID' THEN COALESCE(paid_at, NOW())
          ELSE NULL
        END,
        updated_at = CASE WHEN status IS DISTINCT FROM $2::varchar(20)
          THEN NOW() ELSE updated_at END
      WHERE id = $1
      `,
      [chargeId, mappedStatus, payment.invoiceUrl ?? null],
    );

    await client.query("COMMIT");

    return {
      chargeId,
      status: mappedStatus,
      asaasStatus: payment.status,
      changed: current.status !== mappedStatus,
      requiresReview: false,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
