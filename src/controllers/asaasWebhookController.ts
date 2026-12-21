import { scheduleAsaasPixMonthlyFastReconciliation } from "../services/asaas/asaasPixMonthlyFastReconciliationService.js";
import { configuredPaymentMethodWebhookOwner, recordPaymentMethodWebhook } from "../services/asaas/asaasPaymentMethodAutomation.js";
import { getAsaasAccessBaseUrl } from "../services/asaas/asaasAccessEnvironment.js";
import { scheduleAsaasCheckoutFastReconciliation } from "../services/asaas/asaasCheckoutFastReconciliationService.js";

import { timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";

import { pool } from "../database/database.js";

import {
  asaasConfig,
  ensureAsaasWebhookConfigured,
} from "../config/asaas.js";

import { AppError } from "../utils/AppError.js";

import {
  processAsaasCheckoutWebhookService,
} from "../services/asaas/asaasCheckoutWebhookService.js";

import {
  recordAsaasSubscriptionCreatedWebhookService,
} from "../services/asaas/asaasSubscriptionWebhookService.js";

import {
  recordAsaasPaymentWebhookInboxService,
  markAsaasPaymentWebhookProcessed,
} from "../services/asaas/asaasPaymentWebhookInboxService.js";

import {
  reconcileAsaasPaymentById,
} from "../services/asaas/asaasCheckoutReconciliationService.js";

import {
  syncAsaasRecurringPayment,
} from "../services/asaas/asaasRecurringPaymentService.js";

import {
  syncAdminAsaasManualChargeById,
} from "../services/asaas/asaasManualChargeSyncService.js";

import {
  reviewAsaasAccessAfterPayment,
} from "../services/asaas/asaasPaymentAccessReviewService.js";

type ManualCharge = {
  id: string;
  asaas_payment_id: string | null;
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/* =====================================================
   VALIDAR TOKEN DO WEBHOOK
===================================================== */

function validateWebhookToken(
  receivedToken: string | undefined,
): void {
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
      "Webhook Asaas não autorizado",
      401,
    );
  }
}

/* =====================================================
   WEBHOOK PRINCIPAL DO ASAAS
===================================================== */

export async function handleAsaasWebhook(
  req: Request,
  res: Response,
) {
  const receivedToken = req.header(
    "asaas-access-token",
  );

  validateWebhookToken(receivedToken);
  getAsaasAccessBaseUrl();

  const event =
    typeof req.body?.event === "string"
      ? req.body.event
      : "";

  // A troca de metodo tem sua propria prova financeira; a inbox comum
  // nao deve marcar o checkout como PAID nem reconciliar a recorrencia cedo.
  const changeOwner = configuredPaymentMethodWebhookOwner();
  if (changeOwner) {
    const receipt = await recordPaymentMethodWebhook(pool, changeOwner, req.body);
    if (receipt) return res.status(200).json(receipt);
  }

  /* =====================================================
     CHECKOUT RECORRENTE
  ===================================================== */

  if (event.startsWith("CHECKOUT_")) {
    const result =
      await processAsaasCheckoutWebhookService(
        req.body,
        receivedToken,
      );

    return res.status(200).json(result);
  }

  /* =====================================================
     ASSINATURA CRIADA
  ===================================================== */

  if (event === "SUBSCRIPTION_CREATED") {
    const result =
      await recordAsaasSubscriptionCreatedWebhookService(
        req.body,
        receivedToken,
      );

    return res.status(200).json(result);
  }

  /* =====================================================
     EVENTOS FINANCEIROS
  ===================================================== */

  if (event.startsWith("PAYMENT_")) {
    const receipt =
      await recordAsaasPaymentWebhookInboxService(
        req.body,
        receivedToken,
      );

    /* =================================================
       EVENTO JÁ PROCESSADO
    ================================================= */

    if (receipt.alreadyProcessed) {
      return res.status(200).json({
        received: true,
        duplicate: true,
        event: receipt.eventName,
      });
    }

    /* =================================================
       COBRANÇAS AVULSAS DO ADMINISTRADOR
    ================================================= */

    // Caso PAYMENT_CREATED chegue depois de CHECKOUT_PAID,
    // repetir a tentativa sem aguardar o proximo cron.
    if (
      process.env.ASAAS_ENV === "sandbox" &&
      process.env.ASAAS_WEBHOOK_RECOVERY_ENABLED === "true" &&
      receipt.eventName === "PAYMENT_CREATED" &&
      typeof req.body?.payment?.checkoutSession === "string"
    ) {
      scheduleAsaasCheckoutFastReconciliation({
        type: "PAYMENT_CREATED",
        checkoutId: req.body.payment.checkoutSession,
        paymentId: receipt.paymentId,
      });
    }

    // SERVIU_ASYNC_PAYMENT_WEBHOOK
    // O evento ja foi armazenado na inbox.
    // A conciliacao sera feita pela rotina de recuperacao.
    if (
      (process.env.ASAAS_ENV === "sandbox" || process.env.ASAAS_ENV === "production") &&
      process.env.ASAAS_WEBHOOK_RECOVERY_ENABLED === "true"
    ) {
      scheduleAsaasPixMonthlyFastReconciliation(receipt);
      return res.status(200).json({
        received: true,
        event: receipt.eventName,
        processed: false,
        pending_reconciliation: true,
      });
    }

    if (
      !receipt.subscriptionId &&
      process.env.ASAAS_ENV === "sandbox"
    ) {
      const reference =
        req.body?.payment?.externalReference;

      const externalReference =
        typeof reference === "string" &&
        UUID_REGEX.test(reference)
          ? reference
          : null;

      const manualResult =
        await pool.query<ManualCharge>(
          `
          SELECT
            id,
            asaas_payment_id

          FROM admin_manual_charges

          WHERE provider = 'ASAAS'
            AND (
              asaas_payment_id = $1
              OR id = $2::uuid
            )

          LIMIT 2
          `,
          [
            receipt.paymentId,
            externalReference,
          ],
        );

      if (manualResult.rows.length > 1) {
        console.warn(
          "[ASAAS] Cobrança manual ambígua:",
          receipt.paymentId,
        );

        return res.status(200).json({
          received: true,
          manualCharge: true,
          pending_reconciliation: true,
          reason: "Vínculo ambíguo",
        });
      }

      const manual = manualResult.rows[0];

      if (manual) {
        if (
          manual.asaas_payment_id !==
          receipt.paymentId
        ) {
          return res.status(200).json({
            received: true,
            manualCharge: true,
            pending_reconciliation: true,
            reason: "Vínculo Asaas pendente",
          });
        }

        try {
          const sync =
            await syncAdminAsaasManualChargeById(
              manual.id,
            );

          if (sync.requiresReview) {
            return res.status(200).json({
              received: true,
              manualCharge: true,
              pending_reconciliation: true,
              sync,
            });
          }

          await markAsaasPaymentWebhookProcessed(
            receipt.eventId,
          );

          console.log(
            "[ASAAS] Cobrança avulsa sincronizada:",
            {
              chargeId: manual.id,
              event: receipt.eventName,
              status: sync.status,
            },
          );

          return res.status(200).json({
            received: true,
            event: receipt.eventName,
            manualCharge: true,
            processed: true,
            sync,
          });
        } catch (error) {
          console.error(
            "[ASAAS] Falha na cobrança avulsa:",
            error,
          );

          return res.status(200).json({
            received: true,
            event: receipt.eventName,
            manualCharge: true,
            processed: false,
            pending_reconciliation: true,
          });
        }
      }
    }

    /* =================================================
       MENSALIDADES RECORRENTES
    ================================================= */

    if (receipt.subscriptionId) {

      /* =============================================
         1. CONCILIAR ASSINATURA
      ============================================= */

      const reconciliation =
        await reconcileAsaasPaymentById(
          receipt.paymentId,
        );

      /* =============================================
         2. SINCRONIZAR PAGAMENTO
      ============================================= */

      const sync =
        await syncAsaasRecurringPayment(
          receipt.paymentId,
          receipt.eventId,
        );

      /* =============================================
         3. REAVALIAR ACESSO APÓS PAGAMENTO

         A mensalidade já foi registrada no banco.

         Uma falha nesta etapa não desfaz a
         sincronização financeira nem provoca
         processamento duplicado do webhook.
      ============================================= */

      if (
        sync.processed &&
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
            "[ASAAS ACCESS] Falha na reavaliação:",
            error,
          );
        }
      }

      /* =============================================
         4. RESPONDER AO ASAAS
      ============================================= */

      return res.status(200).json({
        received: true,
        event: receipt.eventName,
        reconciled: reconciliation.linked,
        ...sync,
      });
    }

    /* =================================================
       PAGAMENTOS SEM VÍNCULO RECONHECIDO
    ================================================= */

    console.warn(
      "[ASAAS] Pagamento sem vínculo:",
      receipt.paymentId,
    );

    return res.status(200).json({
      received: true,
      event: receipt.eventName,
      processed: false,
      pending_reconciliation: true,
      reason:
        "Pagamento sem vínculo reconhecido no Serviu",
    });
  }

  /* =====================================================
     EVENTOS NÃO TRATADOS NESTA VERSÃO
  ===================================================== */

  console.log(
    "[ASAAS] Evento não tratado:",
    event,
  );

  return res.status(200).json({
    received: true,
    ignored: true,
    event,
  });
}
