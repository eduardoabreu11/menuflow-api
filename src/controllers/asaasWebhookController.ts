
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

type ManualCharge = {
  id: string;
  asaas_payment_id: string | null;
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

  // Protege todos os tipos de evento.
  validateWebhookToken(receivedToken);

  const event =
    typeof req.body?.event === "string"
      ? req.body.event
      : "";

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
    // Valida, registra e identifica duplicidades.
    const receipt =
      await recordAsaasPaymentWebhookInboxService(
        req.body,
        receivedToken,
      );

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
          manual.asaas_payment_id !== receipt.paymentId
        ) {
          return res.status(200).json({
            received: true,
            manualCharge: true,
            pending_reconciliation: true,
            reason: "Vínculo Asaas pendente",
          });
        }

        try {
          // Consulta o status atual no Asaas.
          // Não confia apenas no evento recebido.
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

          // O evento já foi salvo na inbox.
          // O worker poderá tentar novamente.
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
      if (process.env.ASAAS_ENV !== "sandbox") {
        return res.status(200).json({
          received: true,
          pending_reconciliation: true,
          reason:
            "Processamento recorrente não habilitado em produção",
        });
      }

      // Associa a cobrança à assinatura local.
      const reconciliation =
        await reconcileAsaasPaymentById(
          receipt.paymentId,
        );

      // Consulta e sincroniza o pagamento atual.
      const sync =
        await syncAsaasRecurringPayment(
          receipt.paymentId,
          receipt.eventId,
        );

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

    // Não utilizar mais o financeiro legado.
    // Não criar cobrança nem marcar pagamento
    // como pago sem vínculo confiável.
    //
    // O evento permanece na inbox para análise.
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
