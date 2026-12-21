import { assertProductionPixDatabase } from "./asaasPixProductionPilotProof.js";
import { pixMutationAllowed } from "./asaasPixProductionPilotPolicy.js";
import { pool } from "../../database/database.js";
import { AppError } from "../../utils/AppError.js";
import { discoverAsaasPixMonthlyPayment } from "./asaasPixMonthlyDiscoveryService.js";

/**
 * Concilia reserva PIX mensal previamente criada. Somente Sandbox.
 * Nunca chama POST /payments, nunca registra PAID nem altera acesso.
 * NONE/REVIEW não autorizam repetir o POST de criação.
 */
const ORIGIN = "SERVIU_PIX_MONTHLY_V1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;

type Row = {
  id: string;
  owner_user_id: string;
  subscription_id: string;
  amount: string;
  due_date: string;
  status: string;
  gateway_provider: string;
  gateway_payment_id: string | null;
  gateway_response: { origin?: string; stage?: string; customerId?: string } | null;
  asaas_customer_id: string | null;
  asaas_subscription_id: string | null;
};

export type PixMonthlyReconciliationResult =
  | { decision: "LINKED" | "ALREADY_LINKED"; localPaymentId: string; asaasPaymentId: string }
  | { decision: "NONE" | "REVIEW"; localPaymentId: string; reason: string };

function toCents(value: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) {
    throw new AppError("Valor PIX local invalido", 409);
  }
  const [whole, decimals = ""] = value.split(".");
  const result = Number(whole) * 100 + Number(decimals.padEnd(2, "0"));
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new AppError("Valor PIX local invalido", 409);
  }
  return result;
}

const SQL = `
  SELECT p.id, p.owner_user_id, p.subscription_id, p.amount::text,
         p.due_date::text, p.status, p.gateway_provider,
         p.gateway_payment_id, p.gateway_response,
         u.asaas_customer_id, s.asaas_subscription_id
  FROM payments p
  JOIN subscriptions s ON s.id = p.subscription_id
    AND s.owner_user_id = p.owner_user_id
  JOIN users u ON u.id = p.owner_user_id
    AND u.role = 'RESTAURANT_OWNER'
  WHERE p.id = $1 AND p.owner_user_id = $2
`;

function assertEligible(row: Row | undefined): asserts row is Row {
  if (!row || row.gateway_provider !== "ASAAS" ||
      row.gateway_response?.origin !== ORIGIN ||
      !["REQUESTED", "LINKED"].includes(row.gateway_response?.stage ?? "") ||
      !["PENDING", "OVERDUE"].includes(row.status) ||
      row.asaas_subscription_id !== null ||
      !row.asaas_customer_id || !CUSTOMER.test(row.asaas_customer_id)) {
    throw new AppError("Reserva PIX nao elegivel para conciliacao", 409);
  }
}

export async function reconcileAsaasPixMonthlyPayment(input: {
  ownerUserId: string;
  localPaymentId: string;
}): Promise<PixMonthlyReconciliationResult> {
  if (!pixMutationAllowed(input.ownerUserId)) {
    throw new AppError("Conciliacao PIX restrita ao Sandbox", 403);
  }
  if (!UUID.test(input.ownerUserId) || !UUID.test(input.localPaymentId)) {
    throw new AppError("Identificadores PIX invalidos", 400);
  }

  await assertProductionPixDatabase(input.ownerUserId);
  const initial = await pool.query<Row>(SQL, [input.localPaymentId, input.ownerUserId]);
  const snapshot = initial.rows[0];
  assertEligible(snapshot);
  const expectedCents = toCents(snapshot.amount);

  const result = await discoverAsaasPixMonthlyPayment({
    localPaymentId: snapshot.id,
    asaasCustomerId: snapshot.asaas_customer_id!,
    amount: expectedCents / 100,
    dueDate: snapshot.due_date,
  });
  if (result.decision !== "ONE") {
    return {
      decision: result.decision,
      localPaymentId: input.localPaymentId,
      reason: result.decision === "NONE"
        ? "Nenhuma cobranca encontrada; nao repetir POST automaticamente"
        : result.reason,
    };
  }

  const payment = result.payment;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serializa a conciliacao com as atualizacoes financeiras da assinatura.
    const lockedOwner = await client.query(
      "SELECT id FROM users WHERE id = $1 AND role = 'RESTAURANT_OWNER' FOR UPDATE",
      [input.ownerUserId],
    );
    if (lockedOwner.rowCount !== 1) {
      throw new AppError("Proprietario invalido", 409);
    }
    const locked = await client.query<Row>(`${SQL} FOR UPDATE OF p, s`,
      [input.localPaymentId, input.ownerUserId]);
    const row = locked.rows[0];
    assertEligible(row);
    if (row.subscription_id !== snapshot.subscription_id ||
        row.due_date !== snapshot.due_date ||
        toCents(row.amount) !== expectedCents ||
        row.asaas_customer_id !== snapshot.asaas_customer_id ||
        row.asaas_customer_id !== payment.customer) {
      throw new AppError("Reserva PIX alterada; revisao necessaria", 409);
    }
    if (row.gateway_payment_id !== null) {
      if (row.gateway_payment_id !== payment.id ||
          row.gateway_response?.stage !== "LINKED") {
        throw new AppError("Conflito no identificador Asaas; revisao necessaria", 409);
      }
      await client.query("COMMIT");
      return { decision: "ALREADY_LINKED", localPaymentId: row.id, asaasPaymentId: payment.id };
    }
    if (row.gateway_response?.stage !== "REQUESTED") {
      throw new AppError("Reserva sem requisicao Asaas confirmavel", 409);
    }

    const updated = await client.query<{ id: string }>(`
      UPDATE payments
      SET gateway_payment_id = $2,
          gateway_invoice_url = $3,
          gateway_status = $4,
          gateway_response = $5::jsonb,
          gateway_created_at = COALESCE(gateway_created_at, NOW()),
          gateway_updated_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND gateway_payment_id IS NULL
      RETURNING id
    `, [row.id, payment.id, payment.invoiceUrl, payment.status, JSON.stringify({
      origin: ORIGIN, stage: "LINKED", asaasPaymentId: payment.id,
      customerId: payment.customer, billingType: "PIX",
      dueDate: payment.dueDate, value: payment.value,
      gatewayStatus: payment.status,
    })]);
    if (updated.rowCount !== 1) {
      throw new AppError("Conflito de vinculacao PIX; revisao necessaria", 409);
    }
    await client.query("COMMIT");
    return { decision: "LINKED", localPaymentId: row.id, asaasPaymentId: payment.id };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
