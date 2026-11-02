
import { timingSafeEqual } from "node:crypto";

import { pool } from "../../database/database.js";

import {
  asaasConfig,
  ensureAsaasWebhookConfigured,
} from "../../config/asaas.js";

import { AppError } from "../../utils/AppError.js";

type PaymentEvent = {
  id: string;
  event: string;
  payment: {
    id: string;
    subscription?: string | null;
    checkoutSession?: string | null;
    status?: string;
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

function parseEvent(payload: unknown): PaymentEvent {
  if (!isRecord(payload)) {
    throw new AppError("Payload inválido", 400);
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

  if (
    typeof payload.event !== "string" ||
    !payload.event.startsWith("PAYMENT_") ||
    payload.event.length > 100
  ) {
    throw new AppError(
      "Evento financeiro inválido",
      400,
    );
  }

  if (
    !isRecord(payload.payment) ||
    typeof payload.payment.id !== "string" ||
    !payload.payment.id
  ) {
    throw new AppError(
      "Pagamento não identificado",
      400,
    );
  }

  return payload as PaymentEvent;
}

/* =====================================================
   REGISTRAR EVENTO FINANCEIRO DO ASAAS
===================================================== */

export async function recordAsaasPaymentWebhookInboxService(
  payload: unknown,
  receivedToken: string | undefined,
) {
  validateWebhookToken(receivedToken);

  const event = parseEvent(payload);

  const inserted = await pool.query(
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

  const existing = await pool.query<{
    processed_at: Date | null;
  }>(
    `
    SELECT processed_at
    FROM asaas_webhook_events
    WHERE event_id = $1
    `,
    [event.id],
  );

  return {
    eventId: event.id,
    eventName: event.event,
    paymentId: event.payment.id,
    subscriptionId:
      event.payment.subscription ?? null,
    duplicate: inserted.rowCount === 0,
    alreadyProcessed:
      existing.rows[0]?.processed_at != null,
  };
}

/* =====================================================
   MARCAR EVENTO COMO PROCESSADO
===================================================== */

export async function markAsaasPaymentWebhookProcessed(
  eventId: string,
) {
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
