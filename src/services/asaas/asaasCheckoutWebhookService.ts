import {legacyCheckoutAllowed} from './asaasPaymentMethodLegacyIsolation.js';
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
import { scheduleAsaasCheckoutFastReconciliation } from "./asaasCheckoutFastReconciliationService.js";

import { timingSafeEqual } from "node:crypto";

import { pool } from "../../database/database.js";

import {
  asaasConfig,
  ensureAsaasWebhookConfigured,
} from "../../config/asaas.js";

import { AppError } from "../../utils/AppError.js";

import {
  reconcileStoredAsaasPayments,
} from "./asaasCheckoutReconciliationService.js";

type CheckoutEventName =
  | "CHECKOUT_CREATED"
  | "CHECKOUT_PAID"
  | "CHECKOUT_CANCELED"
  | "CHECKOUT_EXPIRED";

type CheckoutWebhookPayload = {
  id: string;
  event: CheckoutEventName;
  checkout: {
    id: string;
    status?: string;
    customer?: string | null;
    externalReference?: string | null;
  };
};

const checkoutEvents = new Set<string>([
  "CHECKOUT_CREATED",
  "CHECKOUT_PAID",
  "CHECKOUT_CANCELED",
  "CHECKOUT_EXPIRED",
]);

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function parseCheckoutEvent(
  payload: unknown,
): CheckoutWebhookPayload {
  if (!isRecord(payload)) {
    throw new AppError("Webhook inválido", 400);
  }

  if (
    typeof payload.id !== "string" ||
    !payload.id ||
    payload.id.length > 200
  ) {
    throw new AppError("ID do evento inválido", 400);
  }

  if (
    typeof payload.event !== "string" ||
    !checkoutEvents.has(payload.event)
  ) {
    throw new AppError(
      "Evento de checkout não reconhecido",
      400,
    );
  }

  if (
    !isRecord(payload.checkout) ||
    typeof payload.checkout.id !== "string" ||
    !payload.checkout.id ||
    payload.checkout.id.length > 150
  ) {
    throw new AppError(
      "Checkout não identificado",
      400,
    );
  }

  const customer = payload.checkout.customer;

  if (
    customer != null &&
    (
      typeof customer !== "string" ||
      customer.length === 0 ||
      customer.length > 150
    )
  ) {
    throw new AppError(
      "Cliente Asaas inválido",
      400,
    );
  }

  const reference =
    payload.checkout.externalReference;

  if (
    reference != null &&
    (
      typeof reference !== "string" ||
      reference.length > 200
    )
  ) {
    throw new AppError(
      "Referência externa inválida",
      400,
    );
  }

  return payload as CheckoutWebhookPayload;
}

function validateWebhookToken(
  receivedToken: string | undefined,
) {
  ensureAsaasWebhookConfigured();

  const expected = Buffer.from(
    asaasConfig.webhookToken,
    "utf8",
  );

  const received = Buffer.from(
    receivedToken ?? "",
    "utf8",
  );

  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  ) {
    throw new AppError(
      "Token do webhook inválido",
      401,
    );
  }
}

export async function processAsaasCheckoutWebhookService(
  payload: unknown,
  receivedToken: string | undefined,
) {
  validateWebhookToken(receivedToken);
  getAsaasAccessBaseUrl();

  const event = parseCheckoutEvent(payload);
  const client = await pool.connect();

  let sessionId: string | null = null;
  let finalStatus: string | null = null;
  let finalCustomerId: string | null = null;
  let duplicate = false;
  let pendingReconciliation = false;

  try {
    await client.query("BEGIN");

    await client.query(
      `
      INSERT INTO asaas_webhook_events (
        event_id,
        event_name,
        payload
      )
      VALUES ($1, $2, $3::jsonb)
      ON CONFLICT (event_id) DO NOTHING
      `,
      [
        event.id,
        event.event,
        JSON.stringify(payload),
      ],
    );

    const storedEvent = await client.query<{
      processed_at: Date | null;
    }>(
      `
      SELECT processed_at
      FROM asaas_webhook_events
      WHERE event_id = $1
      FOR UPDATE
      `,
      [event.id],
    );

    duplicate =
      storedEvent.rows[0]?.processed_at != null;

    const sessionResult = await client.query<{
      id: string;
      status: string;
      asaas_customer_id: string | null;
    }>(
      `
      SELECT
        id,
        status,
        asaas_customer_id
      FROM asaas_checkout_sessions
      WHERE asaas_checkout_id = $1
            AND (${legacyCheckoutAllowed("asaas_checkout_sessions")})
      FOR UPDATE
      `,
      [event.checkout.id],
    );

    let session = sessionResult.rows[0];

    /*
      Recuperar checkout criado no Asaas quando
      a resposta original nao foi salva localmente.

      Nunca sobrescrever um checkout ja vinculado.
      A alteracao ocorre na transacao do webhook.
    */
    if (
      !session &&
      !duplicate &&
      (
        event.event === "CHECKOUT_CREATED" ||
        event.event === "CHECKOUT_PAID"
      )
    ) {
      const reference = event.checkout.externalReference;

      if (
        typeof reference === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference)
      ) {
        const recovered = await client.query<{
          id: string;
          status: string;
          asaas_customer_id: string | null;
        }>(
          `
          UPDATE asaas_checkout_sessions
          SET
            asaas_checkout_id = $2,
            updated_at = NOW()
          WHERE id = $1::uuid
            AND status = 'CREATING'
            AND asaas_checkout_id IS NULL
            AND (${legacyCheckoutAllowed('asaas_checkout_sessions')})
            AND NOT EXISTS (
              SELECT 1
              FROM asaas_checkout_sessions other
              WHERE other.asaas_checkout_id = $2
                AND other.id <> $1::uuid
            )
          RETURNING
            id,
            status,
            asaas_customer_id
          `,
          [reference, event.checkout.id],
        );

        session = recovered.rows[0];

        /*
          Outra transacao pode ter registrado
          exatamente o mesmo checkout primeiro.
        */
        if (!session) {
          const concurrent = await client.query<{
            id: string;
            status: string;
            asaas_customer_id: string | null;
          }>(
            `
            SELECT
              id,
              status,
              asaas_customer_id
            FROM asaas_checkout_sessions
            WHERE asaas_checkout_id = $1
            AND (${legacyCheckoutAllowed("asaas_checkout_sessions")})
            FOR UPDATE
            `,
            [event.checkout.id],
          );

          session = concurrent.rows[0];
        }
      }
    }

    if (!session) {
      pendingReconciliation = true;
    } else {
      sessionId = session.id;
      finalStatus = session.status;
      finalCustomerId = session.asaas_customer_id;

      // CHECKOUT_PAID exige uma referência exata. Nos demais
      // eventos, se a referência estiver presente, ela também
      // precisa coincidir com a sessão vinculada ao ID Asaas.
      const eventReference = event.checkout.externalReference;
      if (
        (event.event === "CHECKOUT_PAID" &&
          eventReference !== session.id) ||
        (eventReference != null &&
          eventReference !== session.id)
      ) {
        throw new AppError(
          "Checkout com referência divergente",
          409,
        );
      }

      const customerId =
        event.checkout.customer ?? null;

      if (
        customerId &&
        session.asaas_customer_id &&
        session.asaas_customer_id !== customerId
      ) {
        throw new AppError(
          "Cliente Asaas divergente",
          409,
        );
      }

      if (!duplicate) {
        const statusByEvent: Record<
          CheckoutEventName,
          string
        > = {
          CHECKOUT_CREATED: "PENDING",
          CHECKOUT_PAID: "PAID",
          CHECKOUT_CANCELED: "CANCELED",
          CHECKOUT_EXPIRED: "EXPIRED",
        };

        const newStatus =
          statusByEvent[event.event];

        const updated = await client.query<{
          status: string;
          asaas_customer_id: string | null;
        }>(
          `
          UPDATE asaas_checkout_sessions
          SET
            status = CASE
              WHEN status = 'PAID' THEN 'PAID'

              WHEN $2 = 'PENDING'
                AND status IN (
                  'PENDING',
                  'CANCELED',
                  'EXPIRED'
                )
                THEN status

              ELSE $2
            END,

            asaas_customer_id = COALESCE(
              asaas_customer_id,
              $3
            ),

            updated_at = NOW()

          WHERE id = $1

          RETURNING
            status,
            asaas_customer_id
          `,
          [
            session.id,
            newStatus,
            customerId,
          ],
        );

        finalStatus = updated.rows[0]!.status;
        finalCustomerId =
          updated.rows[0]!.asaas_customer_id;

        await client.query(
          `
          UPDATE asaas_webhook_events
          SET processed_at = NOW()
          WHERE event_id = $1
          `,
          [event.id],
        );
      }
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  /* =====================================================
     CONCILIACAO AUTOMATICA - SOMENTE SANDBOX
  ===================================================== */

  const recoveryEnabled =
    process.env.ASAAS_WEBHOOK_RECOVERY_ENABLED === "true";

  if (
    recoveryEnabled &&
    process.env.ASAAS_ENV === "sandbox" &&
    event.event === "CHECKOUT_PAID" &&
    sessionId &&
    finalStatus === "PAID"
  ) {
    pendingReconciliation = true;
    // O webhook ja foi confirmado e persistido. Tentar agora,
    // sem aguardar o cron, mantendo a recuperacao como fallback.
    scheduleAsaasCheckoutFastReconciliation({
      type: "CHECKOUT_PAID",
      checkoutId: event.checkout.id,
    });
  }

  if (
    (!recoveryEnabled || process.env.ASAAS_ENV === "production") &&
    event.event === "CHECKOUT_PAID" &&
    sessionId &&
    finalStatus === "PAID"
  ) {
    try {
      await reconcileStoredAsaasPayments(
        event.checkout.id,
      );
    } catch (error) {
      // O checkout já foi registrado no banco.
      // Falha na conciliação não deve provocar
      // uma resposta 500 para um evento já recebido.
      console.error(
        "[ASAAS] Erro na conciliação do checkout:",
        event.checkout.id,
        error,
      );

      pendingReconciliation = true;
    }
  }

  return {
    received: true,
    duplicate,
    event: event.event,
    checkout_id: event.checkout.id,
    session_id: sessionId,
    status: finalStatus,
    asaas_customer_id: finalCustomerId,
    pending_reconciliation: pendingReconciliation,
  };
}
