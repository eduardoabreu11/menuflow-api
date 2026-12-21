import {legacyCheckoutAllowed} from './asaasPaymentMethodLegacyIsolation.js';
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
import { pool } from "../../database/database.js";
import {
  asaasConfig,
  ensureAsaasWebhookConfigured,
} from "../../config/asaas.js";
import {
  processAsaasCheckoutWebhookService,
} from "./asaasCheckoutWebhookService.js";

type PendingCheckoutEvent = {
  event_id: string;
  event_name: string;
  payload: unknown;
};

export type CheckoutInboxRecoveryResult = {
  examined: number;
  processed: number;
  deferred: number;
  errors: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reprocessa APENAS CHECKOUT_CREATED/CHECKOUT_PAID já recebidos e
 * armazenados pelo webhook autenticado. Nunca faz POST no Asaas,
 * nunca libera outra tentativa de checkout.
 *
 * A consulta só seleciona eventos cuja referência e ID Asaas
 * coincidem com uma sessão conhecida, ou cuja referência aponta
 * para uma reserva CREATING sem ID Asaas.
 */
export async function recoverPendingAsaasCheckoutWebhooks():
  Promise<CheckoutInboxRecoveryResult> {
  if (process.env.ASAAS_WEBHOOK_RECOVERY_ENABLED !== "true") {
    throw new Error("Recuperacao desabilitada");
  }
  getAsaasAccessBaseUrl();

  ensureAsaasWebhookConfigured();

  const pending = await pool.query<PendingCheckoutEvent>(
    `
    SELECT e.event_id, e.event_name, e.payload
    FROM asaas_webhook_events e
    WHERE e.processed_at IS NULL
      AND e.event_name IN ('CHECKOUT_CREATED', 'CHECKOUT_PAID')
      AND jsonb_typeof(e.payload -> 'checkout') = 'object'
      AND (
        EXISTS (
          SELECT 1
          FROM asaas_checkout_sessions c
          WHERE (${legacyCheckoutAllowed("c")}) AND c.asaas_checkout_id =
            e.payload -> 'checkout' ->> 'id'
            AND c.id::text =
              e.payload -> 'checkout' ->> 'externalReference'
        )
        OR EXISTS (
          SELECT 1
          FROM asaas_checkout_sessions c
          WHERE (${legacyCheckoutAllowed('c')}) AND c.status = 'CREATING'
            AND c.asaas_checkout_id IS NULL
            AND c.id::text =
              e.payload -> 'checkout' ->> 'externalReference'
        )
      )
    ORDER BY e.created_at ASC, e.event_id ASC
    LIMIT 20
    `,
  );

  const result: CheckoutInboxRecoveryResult = {
    examined: pending.rows.length,
    processed: 0,
    deferred: 0,
    errors: 0,
  };

  for (const event of pending.rows) {
    const payload = event.payload;
    if (
      !isRecord(payload) ||
      !isRecord(payload.checkout) ||
      payload.id !== event.event_id ||
      payload.event !== event.event_name ||
      typeof payload.checkout.id !== "string"
    ) {
      result.deferred++;
      console.warn("[ASAAS CHECKOUT INBOX] Evento armazenado divergente:", event.event_id);
      continue;
    }

    try {
      // O payload já foi persistido após autenticação na entrada.
      // O serviço reaplica as validações e a transação idempotente.
      const outcome = await processAsaasCheckoutWebhookService(
        payload,
        asaasConfig.webhookToken,
      );

      if (outcome.session_id) {
        result.processed++;
      } else {
        result.deferred++;
      }
    } catch (error) {
      result.errors++;
      console.error("[ASAAS CHECKOUT INBOX] Falha:", event.event_id, error);
    }
  }

  return result;
}
