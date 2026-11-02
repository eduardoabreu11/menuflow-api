
import { pool } from "../../database/database.js";

import {
  reconcileAsaasPaymentById,
} from "./asaasCheckoutReconciliationService.js";

import {
  syncAsaasRecurringPayment,
} from "./asaasRecurringPaymentService.js";

import {
  syncAdminAsaasManualChargeById,
} from "./asaasManualChargeSyncService.js";

type PendingEvent = {
  event_id: string;
  event_name: string;
  payment_id: string;
  asaas_subscription_id: string | null;
  checkout_id: string | null;
  external_reference: string | null;
};

type ManualCharge = {
  id: string;
  asaas_payment_id: string | null;
};

export type RecoveryResult = {
  examined: number;
  processed: number;
  deferred: number;
  errors: number;
};

async function markEventProcessed(
  eventId: string,
): Promise<void> {
  await pool.query(
    `
    UPDATE asaas_webhook_events
    SET processed_at = NOW()
    WHERE event_id = $1
      AND processed_at IS NULL
    `,
    [eventId],
  );
}

async function findManualCharges(
  paymentId: string,
  externalReference: string | null,
): Promise<ManualCharge[]> {
  const result = await pool.query<ManualCharge>(
    `
    SELECT
      id,
      asaas_payment_id
    FROM admin_manual_charges
    WHERE provider = 'ASAAS'
      AND (
        asaas_payment_id = $1
        OR id::text = $2::text
      )
    LIMIT 2
    `,
    [paymentId, externalReference],
  );

  return result.rows;
}

async function hasLocalRecurringPayment(
  paymentId: string,
  subscriptionId: string | null,
  checkoutId: string | null,
): Promise<boolean> {
  const result = await pool.query(
    `
    SELECT 1
    WHERE
      EXISTS (
        SELECT 1
        FROM subscriptions s
        WHERE s.asaas_subscription_id = $1
      )
      OR EXISTS (
        SELECT 1
        FROM asaas_checkout_sessions c
        WHERE c.asaas_checkout_id = $2
          AND c.status = 'PAID'
      )
      OR EXISTS (
        SELECT 1
        FROM payments p
        JOIN subscriptions s
          ON s.id = p.subscription_id
        WHERE p.gateway_payment_id = $3
          AND s.asaas_subscription_id IS NOT NULL
      )
    `,
    [
      subscriptionId,
      checkoutId,
      paymentId,
    ],
  );

  return (result.rowCount ?? 0) > 0;
}

/* =====================================================
   RECUPERAR WEBHOOKS FINANCEIROS PENDENTES
===================================================== */

export async function recoverPendingAsaasWebhooks():
  Promise<RecoveryResult> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Recuperação habilitada somente no Sandbox",
    );
  }

  // Busca cobranças recorrentes conhecidas
  // e cobranças avulsas criadas pelo administrador.
  //
  // Outros eventos continuam armazenados,
  // mas não serão processados automaticamente.
  const pending = await pool.query<PendingEvent>(
    `
    SELECT
      e.event_id,
      e.event_name,

      e.payload -> 'payment' ->> 'id'
        AS payment_id,

      e.payload -> 'payment' ->> 'subscription'
        AS asaas_subscription_id,

      e.payload -> 'payment' ->> 'checkoutSession'
        AS checkout_id,

      e.payload -> 'payment' ->> 'externalReference'
        AS external_reference

    FROM asaas_webhook_events e

    WHERE e.processed_at IS NULL

      AND e.event_name IN (
        'PAYMENT_CREATED',
        'PAYMENT_CONFIRMED',
        'PAYMENT_RECEIVED',
        'PAYMENT_OVERDUE',
        'PAYMENT_REFUNDED',
        'PAYMENT_DELETED'
      )

      AND (
        e.payload -> 'payment' ->> 'id'
      ) ~ '^pay_[A-Za-z0-9]+$'

      AND (
        EXISTS (
          SELECT 1
          FROM subscriptions s
          WHERE s.asaas_subscription_id =
            e.payload -> 'payment' ->> 'subscription'
        )

        OR EXISTS (
          SELECT 1
          FROM asaas_checkout_sessions c
          WHERE c.asaas_checkout_id =
            e.payload -> 'payment' ->> 'checkoutSession'
            AND c.status = 'PAID'
        )

        OR EXISTS (
          SELECT 1
          FROM payments p
          JOIN subscriptions s
            ON s.id = p.subscription_id
          WHERE p.gateway_payment_id =
            e.payload -> 'payment' ->> 'id'
            AND s.asaas_subscription_id IS NOT NULL
        )

        OR EXISTS (
          SELECT 1
          FROM admin_manual_charges m
          WHERE m.provider = 'ASAAS'
            AND (
              m.asaas_payment_id =
                e.payload -> 'payment' ->> 'id'

              OR m.id::text =
                e.payload -> 'payment' ->>
                  'externalReference'
            )
        )
      )

    ORDER BY e.created_at ASC
    LIMIT 25
    `,
  );

  const result: RecoveryResult = {
    examined: pending.rows.length,
    processed: 0,
    deferred: 0,
    errors: 0,
  };

  for (const event of pending.rows) {
    try {
      /* =============================================
         1. IDENTIFICAR COBRANÇA MANUAL ASAAS
      ============================================= */

      const manualCharges = await findManualCharges(
        event.payment_id,
        event.external_reference,
      );

      if (manualCharges.length > 1) {
        result.deferred++;

        console.warn(
          "[ASAAS RECOVERY] Cobrança manual ambígua:",
          event.payment_id,
        );

        continue;
      }

      const manual = manualCharges[0];

      if (manual) {
        // Uma cobrança manual não pode pertencer
        // a uma assinatura recorrente.
        if (event.asaas_subscription_id) {
          result.deferred++;

          console.warn(
            "[ASAAS RECOVERY] Cobrança manual com assinatura:",
            event.payment_id,
          );

          continue;
        }

        // Não associar automaticamente IDs ainda
        // não vinculados ou divergentes.
        if (
          manual.asaas_payment_id !== event.payment_id
        ) {
          result.deferred++;

          console.warn(
            "[ASAAS RECOVERY] Aguardando vínculo manual:",
            event.payment_id,
          );

          continue;
        }

        // Consulta o estado atual na API do Asaas.
        // Não confia apenas no payload do webhook.
        const sync =
          await syncAdminAsaasManualChargeById(
            manual.id,
          );

        if (sync.requiresReview) {
          result.deferred++;

          console.warn(
            "[ASAAS RECOVERY] Cobrança manual em revisão:",
            event.payment_id,
          );

          continue;
        }

        // A sincronização já foi concluída.
        // Marcar evento como processado.
        await markEventProcessed(event.event_id);

        result.processed++;

        console.log(
          `[ASAAS RECOVERY] MANUAL OK: ${event.event_name} / ${event.payment_id}`,
        );

        continue;
      }

      /* =============================================
         2. ASSINATURA RECORRENTE
      ============================================= */

      const isRecurring =
        await hasLocalRecurringPayment(
          event.payment_id,
          event.asaas_subscription_id,
          event.checkout_id,
        );

      if (!isRecurring) {
        result.deferred++;

        console.warn(
          "[ASAAS RECOVERY] Pagamento sem vínculo:",
          event.payment_id,
        );

        continue;
      }

      // Se a cobrança ainda não estiver vinculada
      // a uma assinatura local, tentar conciliar
      // pelo checkout e pelos dados atuais do Asaas.
      const existingSubscription =
        await pool.query(
          `
          SELECT 1
          FROM subscriptions
          WHERE asaas_subscription_id = $1
          LIMIT 1
          `,
          [event.asaas_subscription_id],
        );

      if (existingSubscription.rowCount === 0) {
        await reconcileAsaasPaymentById(
          event.payment_id,
        );
      }

      // Este serviço consulta o Asaas e
      // atualiza o pagamento recorrente.
      const sync =
        await syncAsaasRecurringPayment(
          event.payment_id,
          event.event_id,
        );

      if (sync.processed) {
        result.processed++;

        console.log(
          `[ASAAS RECOVERY] RECORRENTE OK: ${event.event_name} / ${event.payment_id}`,
        );
      } else {
        result.deferred++;

        console.log(
          `[ASAAS RECOVERY] Pendente: ${event.payment_id} - ${sync.reason ?? "sem conciliação"}`,
        );
      }
    } catch (error) {
      result.errors++;

      console.error(
        `[ASAAS RECOVERY] Falha: ${event.payment_id}`,
        error,
      );

      // O evento continua pendente
      // para uma tentativa posterior.
    }
  }

  return result;
}
