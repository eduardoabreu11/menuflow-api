
import { timingSafeEqual } from "node:crypto";

import { pool } from "../../database/database.js";

import {
  asaasConfig,
  ensureAsaasWebhookConfigured,
} from "../../config/asaas.js";

import { AppError } from "../../utils/AppError.js";

type AsaasSubscriptionEvent = {
  id: string;
  event: "SUBSCRIPTION_CREATED";
  subscription: {
    id: string;
    status?: string;
    customer?: string;
    externalReference?: string | null;
    cycle?: string;
    value?: number;
    nextDueDate?: string;
  };
};

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function validateToken(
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

function parseSubscriptionEvent(
  payload: unknown,
): AsaasSubscriptionEvent {
  if (!isRecord(payload)) {
    throw new AppError(
      "Payload do webhook inválido",
      400,
    );
  }

  if (
    typeof payload.id !== "string" ||
    !payload.id ||
    payload.id.length > 200
  ) {
    throw new AppError(
      "ID do evento inválido",
      400,
    );
  }

  if (payload.event !== "SUBSCRIPTION_CREATED") {
    throw new AppError(
      "Evento de assinatura inválido",
      400,
    );
  }

  if (
    !isRecord(payload.subscription) ||
    typeof payload.subscription.id !== "string" ||
    !payload.subscription.id ||
    payload.subscription.id.length > 150
  ) {
    throw new AppError(
      "ID da assinatura Asaas inválido",
      400,
    );
  }

  return payload as AsaasSubscriptionEvent;
}

/* =====================================================
   RECEBER CRIACAO DE ASSINATURA DO ASAAS
===================================================== */

export async function recordAsaasSubscriptionCreatedWebhookService(
  payload: unknown,
  receivedToken: string | undefined,
) {
  validateToken(receivedToken);

  const event = parseSubscriptionEvent(payload);

  // Armazena o evento uma única vez.
  // O processamento financeiro ocorrerá após
  // a conciliação da assinatura e do checkout.
  const result = await pool.query<{ event_id: string }>(
    `
    INSERT INTO asaas_webhook_events (
      event_id,
      event_name,
      payload
    )
    VALUES ($1, $2, $3::jsonb)
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id
    `,
    [
      event.id,
      event.event,
      JSON.stringify(payload),
    ],
  );

  return {
    received: true,
    duplicate: result.rowCount === 0,
    event: event.event,
    asaas_subscription_id: event.subscription.id,
    pending_reconciliation: true,
  };
}
