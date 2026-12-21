import {legacyCheckoutAllowed} from './asaasPaymentMethodLegacyIsolation.js';
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
import { pool } from "../../database/database.js";

import {
  listAsaasCheckoutPaymentIds,
} from "./asaasCheckoutPaymentDiscoveryService.js";

import {
  reconcileAsaasPaymentById,
} from "./asaasCheckoutReconciliationService.js";

import {
  syncAsaasRecurringPayment,
} from "./asaasRecurringPaymentService.js";

import {
  reviewAsaasAccessAfterPayment,
} from "./asaasPaymentAccessReviewService.js";

type Candidate = {
  id: string;
  asaas_checkout_id: string;
};

export type PaidCheckoutRecoveryResult = {
  examined: number;
  recovered: number;
  deferred: number;
  errors: number;
};

export async function recoverPaidAsaasCheckouts():
  Promise<PaidCheckoutRecoveryResult> {

  getAsaasAccessBaseUrl();

  const candidates = await pool.query<Candidate>(
    `
    SELECT
      c.id,
      c.asaas_checkout_id

    FROM asaas_checkout_sessions c

    WHERE (${legacyCheckoutAllowed('c')}) AND c.status = 'PAID'
      AND c.asaas_checkout_id IS NOT NULL

      AND EXISTS (
        SELECT 1
        FROM asaas_webhook_events e
        WHERE e.event_name = 'CHECKOUT_PAID'
          AND e.processed_at IS NOT NULL
          AND e.payload -> 'checkout' ->> 'id' =
              c.asaas_checkout_id
          AND e.payload -> 'checkout' ->> 'externalReference' =
              c.id::text
      )

      AND (
        c.subscription_id IS NULL

        OR NOT EXISTS (
          SELECT 1
          FROM payments p
          WHERE p.subscription_id = c.subscription_id
            AND p.gateway_provider = 'ASAAS'
            AND p.gateway_payment_id IS NOT NULL
        )
      )

    ORDER BY c.updated_at ASC
    LIMIT 10
    `,
  );

  const result: PaidCheckoutRecoveryResult = {
    examined: candidates.rows.length,
    recovered: 0,
    deferred: 0,
    errors: 0,
  };

  for (const candidate of candidates.rows) {
    try {
      const paymentIds =
        await listAsaasCheckoutPaymentIds(
          candidate.asaas_checkout_id,
        );

      // Nao escolher arbitrariamente entre cobrancas.
      if (paymentIds.length !== 1) {
        result.deferred++;
        console.warn(
          "[ASAAS CHECKOUT RECOVERY] Quantidade de cobrancas requer revisao:",
          {
            checkoutId: candidate.id,
            count: paymentIds.length,
          },
        );
        continue;
      }

      const paymentId = paymentIds[0]!;

      const reconciliation =
        await reconcileAsaasPaymentById(paymentId);

      if (!reconciliation.linked) {
        result.deferred++;
        console.warn(
          "[ASAAS CHECKOUT RECOVERY] Conciliacao pendente:",
          {
            checkoutId: candidate.id,
            reason: reconciliation.reason,
          },
        );
        continue;
      }

      const sync =
        await syncAsaasRecurringPayment(paymentId);

      if (!sync.processed) {
        result.deferred++;
        continue;
      }

      result.recovered++;

      if (
        sync.status === "PAID" &&
        sync.paymentId
      ) {
        try {
          await reviewAsaasAccessAfterPayment(
            sync.paymentId,
          );
        } catch (error) {
          console.error(
            "[ASAAS CHECKOUT RECOVERY] Falha na revisao de acesso:",
            error,
          );
        }
      }
    } catch (error) {
      result.errors++;

      console.error(
        "[ASAAS CHECKOUT RECOVERY] Falha no checkout:",
        candidate.id,
        error,
      );
    }
  }

  return result;
}