import {legacyPaymentAllowed} from './asaasPaymentMethodLegacyIsolation.js';
import { productionPixPilotOwners,productionPixGeneralEnabled } from "./asaasPixProductionPilotPolicy.js";
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";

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

import {
  reviewAsaasAccessAfterPayment,
} from "./asaasPaymentAccessReviewService.js";

// SERVIU_PIX_WORKER_V1
import { syncAsaasPixMonthlyWebhook } from "./asaasPixMonthlyWebhookSyncService.js";

/* =====================================================
   TIPOS
===================================================== */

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

/* =====================================================
   MARCAR EVENTO COMO PROCESSADO
===================================================== */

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

/* =====================================================
   LOCALIZAR COBRANÃ‡AS AVULSAS
===================================================== */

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

/* =====================================================
   VERIFICAR VÃNCULO RECORRENTE LOCAL
===================================================== */

async function hasLocalRecurringPayment(
  paymentId: string,
  subscriptionId: string | null,
  checkoutId: string | null,
): Promise<boolean> {
  const result = await pool.query<{ linked: boolean }>(
    `
    SELECT (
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
    ) AS linked
    `,
    [
      subscriptionId,
      checkoutId,
      paymentId,
    ],
  );

  return result.rows[0]?.linked === true;
}

/* =====================================================
   RECUPERAR WEBHOOKS FINANCEIROS PENDENTES
===================================================== */

export async function recoverPendingAsaasWebhooks():
  Promise<RecoveryResult> {

  /* =====================================================
     1. VALIDAR AMBIENTE
  ===================================================== */

  getAsaasAccessBaseUrl();

  /* =====================================================
     2. LOCALIZAR EVENTOS PENDENTES

     Recupera somente:
     - Pagamentos recorrentes conhecidos;
     - CobranÃ§as manuais do administrador.

     Eventos sem vÃ­nculo confiÃ¡vel continuam
     armazenados para anÃ¡lise.
  ===================================================== */

  const owners=productionPixPilotOwners();
  const general=productionPixGeneralEnabled();
  const productionPixOwner=owners.length&&!general?owners:null;
  const pixEnabled=(process.env.ASAAS_ENV==="sandbox" && process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED==="true") || owners.length>0;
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
      AND (${legacyPaymentAllowed("e")})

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
      ) ~ '^pay_[A-Za-z0-9_]+$'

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

        -- PIX mensal: reconhecer reservas vinculadas a pagamentos avulsos.
        OR EXISTS (
          SELECT 1
          FROM payments p
          JOIN subscriptions s ON s.id = p.subscription_id
          WHERE $1::boolean = TRUE
            AND ($2::uuid[] IS NULL OR p.owner_user_id=ANY($2::uuid[]))
            AND (${process.env.ASAAS_ENV==='production'?"s.owner_user_id=p.owner_user_id AND s.status IN ('PENDING','ACTIVE','OVERDUE') AND p.gateway_response->>'stage'='LINKED' AND p.gateway_payment_id=e.payload->'payment'->>'id'":"TRUE"})
            AND s.asaas_subscription_id IS NULL
            AND p.gateway_provider = 'ASAAS'
            AND p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1'
            AND (
              p.gateway_payment_id = e.payload -> 'payment' ->> 'id'
              OR p.id::text = e.payload -> 'payment' ->> 'externalReference'
            )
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

    ORDER BY CASE WHEN ${process.env.ASAAS_ENV==='production'?'$1::boolean':'FALSE'} AND EXISTS(
      SELECT 1 FROM payments pp WHERE ($2::uuid[] IS NULL OR pp.owner_user_id=ANY($2::uuid[]))
        AND pp.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1'
        AND pp.gateway_payment_id=e.payload->'payment'->>'id'
    ) THEN 1 ELSE 0 END, e.created_at ASC

    LIMIT 25
    `,
    [
      pixEnabled, productionPixOwner,
    ],
  );

  /* =====================================================
     3. INICIALIZAR RESULTADO
  ===================================================== */

  const result: RecoveryResult = {
    examined: pending.rows.length,
    processed: 0,
    deferred: 0,
    errors: 0,
  };

  /* =====================================================
     4. PROCESSAR CADA EVENTO
  ===================================================== */

  for (const event of pending.rows) {
    try {
      /* =============================================
         4.1. IDENTIFICAR COBRANÃ‡A MANUAL ASAAS
      ============================================= */

      const manualCharges =
        await findManualCharges(
          event.payment_id,
          event.external_reference,
        );

      if (manualCharges.length > 1) {
        result.deferred++;

        console.warn(
          "[ASAAS RECOVERY] CobranÃ§a manual ambÃ­gua:",
          event.payment_id,
        );

        continue;
      }

      const manual = manualCharges[0];

      /* =============================================
         4.2. PROCESSAR COBRANÃ‡A MANUAL
      ============================================= */

      if (manual) {
        if (process.env.ASAAS_ENV === "production") {
          result.deferred++;
          continue;
        }
        // CobranÃ§a manual nÃ£o pode ser recorrente.
        if (event.asaas_subscription_id) {
          result.deferred++;

          console.warn(
            "[ASAAS RECOVERY] CobranÃ§a manual com assinatura:",
            event.payment_id,
          );

          continue;
        }

        // NÃ£o associar pagamentos a vÃ­nculos
        // diferentes dos registrados no banco.
        if (
          manual.asaas_payment_id !==
          event.payment_id
        ) {
          result.deferred++;

          console.warn(
            "[ASAAS RECOVERY] Aguardando vÃ­nculo manual:",
            event.payment_id,
          );

          continue;
        }

        // Confirma situaÃ§Ã£o atual diretamente
        // na API do Asaas.
        const sync =
          await syncAdminAsaasManualChargeById(
            manual.id,
          );

        if (sync.requiresReview) {
          result.deferred++;

          console.warn(
            "[ASAAS RECOVERY] CobranÃ§a manual em revisÃ£o:",
            event.payment_id,
          );

          continue;
        }

        await markEventProcessed(
          event.event_id,
        );

        result.processed++;

        console.log(
          `[ASAAS RECOVERY] MANUAL OK: ${event.event_name} / ${event.payment_id}`,
        );

        continue;
      }

      /* =============================================
         4.3. IDENTIFICAR PAGAMENTO RECORRENTE
      ============================================= */

      // SERVIU_PIX_WORKER_V1: fluxo isolado, somente Sandbox.
      // Nao altera assinaturas nem concede acesso ao restaurante.
      if (
        pixEnabled &&
        !event.asaas_subscription_id &&
        !event.checkout_id
      ) {
        const pixCandidates = await pool.query<{ id: string }>(`
          SELECT p.id
          FROM payments p
          JOIN subscriptions s ON s.id = p.subscription_id
          WHERE s.asaas_subscription_id IS NULL
            AND ($3::uuid[] IS NULL OR p.owner_user_id=ANY($3::uuid[]))
            AND (${process.env.ASAAS_ENV==='production'?"s.owner_user_id=p.owner_user_id AND s.status IN ('PENDING','ACTIVE','OVERDUE') AND p.gateway_response->>'stage'='LINKED' AND p.gateway_payment_id=$1":"TRUE"})
            AND p.gateway_provider = 'ASAAS'
            AND p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1'
            AND (
              p.gateway_payment_id = $1
              OR p.id::text = $2
            )
          LIMIT 2
        `, [event.payment_id, event.external_reference, productionPixOwner]);

        if (pixCandidates.rows.length > 1) {
          result.deferred++;
          console.warn("[ASAAS RECOVERY] PIX ambiguo:", event.payment_id);
          continue;
        }
        if (pixCandidates.rows.length === 1) {
          const pix = await syncAsaasPixMonthlyWebhook(event.event_id, event.payment_id);
          if (pix.decision === "PROCESSED" || pix.decision === "ALREADY_PROCESSED") {
            result.processed++;
            console.log(`[ASAAS RECOVERY] PIX OK: ${event.event_name} / ${event.payment_id}`);
          } else {
            result.deferred++;
            console.warn(`[ASAAS RECOVERY] PIX ${pix.decision}:`, "reason" in pix ? pix.reason : "Sem detalhes");
          }
          continue;
        }
      }
      const isRecurring =
        await hasLocalRecurringPayment(
          event.payment_id,
          event.asaas_subscription_id,
          event.checkout_id,
        );

      if (!isRecurring) {
        result.deferred++;

        console.warn(
          "[ASAAS RECOVERY] Pagamento sem vÃ­nculo:",
          event.payment_id,
        );

        continue;
      }

      /* =============================================
         4.4. CONCILIAR ASSINATURA, SE NECESSÃRIO
      ============================================= */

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

      /* =============================================
         4.5. SINCRONIZAR PAGAMENTO RECORRENTE
      ============================================= */

      const sync =
        await syncAsaasRecurringPayment(
          event.payment_id,
          event.event_id,
        );

      /* =============================================
         4.6. PAGAMENTO SINCRONIZADO
      ============================================= */

      if (sync.processed) {
        result.processed++;

        console.log(
          `[ASAAS RECOVERY] RECORRENTE OK: ${event.event_name} / ${event.payment_id}`,
        );

        /* ===========================================
           4.7. REAVALIAR ACESSO FINANCEIRO

           Somente apÃ³s pagamento confirmado.

           O serviÃ§o respeita a configuraÃ§Ã£o:
           ASAAS_BILLING_ACCESS_ENFORCEMENT

           Uma falha na reavaliaÃ§Ã£o nÃ£o desfaz
           o pagamento registrado anteriormente.
        =========================================== */

        if (
          !sync.duplicate &&
          sync.status === "PAID" &&
          sync.paymentId
        ) {
          try {
            await reviewAsaasAccessAfterPayment(
              sync.paymentId,
            );
          } catch (error) {
            console.error(
              "[ASAAS RECOVERY] Falha na reavaliaÃ§Ã£o de acesso:",
              {
                paymentId: sync.paymentId,
                error,
              },
            );
          }
        }
      } else {
        /* ===========================================
           4.8. PAGAMENTO AINDA PENDENTE
        =========================================== */

        result.deferred++;

        console.log(
          `[ASAAS RECOVERY] Pendente: ${event.payment_id} - ${sync.reason ?? "sem conciliaÃ§Ã£o"}`,
        );
      }
    } catch (error) {
      /* =============================================
         4.9. FALHA NO PROCESSAMENTO

         O evento permanece pendente para
         uma prÃ³xima tentativa.
      ============================================= */

      result.errors++;

      console.error(
        `[ASAAS RECOVERY] Falha: ${event.payment_id}`,
        error,
      );
    }
  }

  /* =====================================================
     5. RETORNAR RESUMO DA RECUPERAÃ‡ÃƒO
  ===================================================== */

  return result;
}
