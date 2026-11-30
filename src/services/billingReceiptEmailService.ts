import { pool } from "../database/database.js";
import { sendEmailService } from "./emailService.js";

type ReceiptKind = "INITIAL_CHECKOUT" | "RECURRING_PAYMENT";

type ReceiptJob = {
  id: string;
  kind: ReceiptKind;
  source_id: string;
  recipient_email: string;
  recipient_name: string;
  restaurant_name: string;
  plan_name: string;
  amount: string;
  attempts: number;
};

export type ReceiptRunResult = {
  enqueued: number;
  sent: number;
  failed: number;
};

const MAX_ATTEMPTS = 6;
const BATCH_SIZE = 5;

function money(amount: string): string {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(Number(amount));
}

export function formatBillingReceipt(job: ReceiptJob): {
  subject: string;
  message: string;
} {
  const name = job.recipient_name.trim() || "cliente";
  const value = money(job.amount);

  if (job.kind === "INITIAL_CHECKOUT") {
    return {
      subject: "Serviu | Contratação confirmada",
      message: [
        `Olá, ${name}!`,
        "",
        "Seu pagamento inicial foi confirmado e sua assinatura do Serviu foi ativada.",
        `Restaurante: ${job.restaurant_name}`,
        `Plano: ${job.plan_name}`,
        `Valor da contratação: ${value}`,
        "",
        "Você já pode acessar o painel do Serviu.",
        "As mensalidades futuras serão acompanhadas separadamente.",
        "",
        "Equipe Serviu",
      ].join("\n"),
    };
  }

  return {
    subject: "Serviu | Mensalidade paga",
    message: [
      `Olá, ${name}!`,
      "",
      "Confirmamos o recebimento da mensalidade do Serviu.",
      `Restaurante: ${job.restaurant_name}`,
      `Plano: ${job.plan_name}`,
      `Valor recebido: ${value}`,
      "",
      "Você pode consultar o histórico financeiro no painel.",
      "",
      "Equipe Serviu",
    ].join("\n"),
  };
}

async function enqueueReceipts(): Promise<number> {
  // A confirmação inicial depende do CHECKOUT_PAID autenticado e processado,
  // da associação à assinatura ativa e da mesma referência externa.
  const initial = await pool.query(
    `
    INSERT INTO public.billing_email_outbox (
      kind, source_id, recipient_email, recipient_name,
      restaurant_name, plan_name, amount
    )
    SELECT
      'INITIAL_CHECKOUT', c.id, u.email, u.name,
      r.name, s.plan_name, c.amount
    FROM public.asaas_checkout_sessions c
    JOIN public.subscriptions s
      ON s.id = c.subscription_id
     AND s.owner_user_id = c.owner_user_id
     AND s.restaurant_id = c.restaurant_id
     AND s.status = 'ACTIVE'
     AND s.asaas_subscription_id = c.asaas_subscription_id
    JOIN public.restaurants r
      ON r.id = c.restaurant_id
     AND r.owner_user_id = c.owner_user_id
    JOIN public.users u ON u.id = c.owner_user_id
    WHERE c.status = 'PAID'
      AND c.asaas_checkout_id IS NOT NULL
      AND c.asaas_subscription_id IS NOT NULL
      AND NULLIF(BTRIM(u.email), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.asaas_webhook_events e
        WHERE e.event_name = 'CHECKOUT_PAID'
          AND e.processed_at IS NOT NULL
          AND e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
          AND e.payload -> 'checkout' ->> 'externalReference' = c.id::text
      )
    ON CONFLICT (kind, source_id) DO NOTHING
    `,
  );

  // Só gera recibo de mensalidade quando há pagamento PAID real no banco.
  // PAYMENT_CREATED e mensalidades PENDING não são considerados quitação.
  const recurring = await pool.query(
    `
    INSERT INTO public.billing_email_outbox (
      kind, source_id, recipient_email, recipient_name,
      restaurant_name, plan_name, amount
    )
    SELECT
      'RECURRING_PAYMENT', p.id, u.email, u.name,
      r.name, s.plan_name, p.amount
    FROM public.payments p
    JOIN public.subscriptions s
      ON s.id = p.subscription_id
     AND s.owner_user_id = p.owner_user_id
     AND s.restaurant_id = p.restaurant_id
     AND s.asaas_subscription_id IS NOT NULL
    JOIN public.restaurants r
      ON r.id = p.restaurant_id
     AND r.owner_user_id = p.owner_user_id
    JOIN public.users u ON u.id = p.owner_user_id
    WHERE p.status = 'PAID'
      AND p.paid_at IS NOT NULL
      AND p.gateway_provider = 'ASAAS'
      AND p.gateway_payment_id IS NOT NULL
      AND p.gateway_status IN ('CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH')
      AND NULLIF(BTRIM(u.email), '') IS NOT NULL
    ON CONFLICT (kind, source_id) DO NOTHING
    `,
  );

  return (initial.rowCount ?? 0) + (recurring.rowCount ?? 0);
}

async function claimReceipt(): Promise<ReceiptJob | null> {
  // Seleção + claim atômicos; seguro entre instâncias usando SKIP LOCKED.
  const claimed = await pool.query<ReceiptJob>(
    `
    WITH candidate AS (
      SELECT id FROM public.billing_email_outbox
      WHERE attempts < $1
        AND (
          (status IN ('PENDING', 'FAILED') AND next_retry_at <= NOW())
          OR (status = 'SENDING' AND locked_at < NOW() - INTERVAL '20 minutes')
        )
      ORDER BY created_at ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE public.billing_email_outbox AS outbox
    SET status = 'SENDING',
        locked_at = NOW(),
        attempts = attempts + 1,
        updated_at = NOW()
    FROM candidate
    WHERE outbox.id = candidate.id
    RETURNING outbox.*
    `,
    [MAX_ATTEMPTS],
  );

  return claimed.rows[0] ?? null;
}

async function markSent(job: ReceiptJob, providerId: string): Promise<void> {
  await pool.query(
    `
    UPDATE public.billing_email_outbox
    SET status = 'SENT', sent_at = NOW(),
        provider_message_id = $2, locked_at = NULL,
        last_error = NULL, updated_at = NOW()
    WHERE id = $1 AND status = 'SENDING'
    `,
    [job.id, providerId],
  );
}

async function markFailed(job: ReceiptJob, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : "Falha desconhecida";
  const minutes = Math.min(60, 2 ** Math.min(job.attempts, 5));
  await pool.query(
    `
    UPDATE public.billing_email_outbox
    SET status = 'FAILED', locked_at = NULL,
        next_retry_at = NOW() + ($2::int * INTERVAL '1 minute'),
        last_error = LEFT($3, 500), updated_at = NOW()
    WHERE id = $1 AND status = 'SENDING'
    `,
    [job.id, minutes, message],
  );
}

export async function processBillingReceiptEmails(): Promise<ReceiptRunResult> {
  const enqueued = await enqueueReceipts();
  const result: ReceiptRunResult = { enqueued, sent: 0, failed: 0 };

  for (let i = 0; i < BATCH_SIZE; i++) {
    const job = await claimReceipt();
    if (!job) break;

    try {
      const content = formatBillingReceipt(job);
      const response = await sendEmailService({
        to: job.recipient_email,
        subject: content.subject,
        message: content.message,
        idempotencyKey: `serviu-billing/${job.kind}/${job.source_id}`,
      });

      await markSent(job, response.id);
      result.sent++;
    } catch (error) {
      await markFailed(job, error);
      result.failed++;
      console.error("[SERVIU EMAIL] Falha no envio:", { id: job.id });
    }
  }

  return result;
}
