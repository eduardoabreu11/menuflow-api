import { pool } from "../../database/database.js";
import {
  previewAsaasBillingPause,
  type PausePreview,
} from "./asaasBillingPausePreviewService.js";
import type { BillingPauseState } from "./asaasSubscriptionPausePolicy.js";
import { reconcileFutureInvoicesAfterPause } from "./asaasFutureInvoiceCleanupService.js";

/**
 * ETAPA 4 - Orquestrador isolado de suspensao/reativacao.
 *
 * PROTECOES TEMPORARIAS DE DESENVOLVIMENTO:
 * - Somente PostgreSQL LOCAL: serviu_access_test ou uma assinatura explicitamente autorizada em serviu_dev;
 * - Somente Asaas Sandbox;
 * - Flag separada ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED=true;
 * - Chamado pelo worker de suspensao e pelo servico de reavaliacao do webhook;
 * - Faturas pre-geradas so sao removidas apos INACTIVE confirmado,
 *   com auditoria por ID; nunca apaga faturas pagas ou bloqueios MASTER.
 *
 * O estado *_PENDING e gravado ANTES do PUT. Falhas de rede deixam
 * a operacao pendente, e a proxima chamada consulta o gateway antes
 * de qualquer tentativa de repeticao.
 */

type Transition = "PAUSE" | "RESUME";
type LocalRow = {
  id: string;
  owner_user_id: string;
  status: string;
  billing_pause_state: BillingPauseState;
  billing_pause_payment_id: string | null;
  billing_restart_due_date: string | null;
  monthly_price: number;
  asaas_customer_id: string;
};
type RestaurantRow = {
  id: string;
  status: string;
  admin_blocked_at: Date | null;
  billing_blocked_at: Date | null;
};
type PendingEvent = {
  id: string;
  operation: Transition;
  asaas_payment_id: string;
  requested_next_due_date: string | null;
};
type GatewaySubscription = {
  id: string;
  customer: string;
  status: string;
  cycle: string;
  value: number;
  nextDueDate?: string | null;
};
type GatewayPayment = {
  id: string;
  subscription?: string | null;
  customer: string;
  status: string;
  value: number;
};
type PgClient = import("pg").PoolClient;

export type BillingPauseTransitionResult = {
  action: "PAUSE" | "RESUME" | "NONE" | "REVIEW";
  applied: boolean;
  pending: boolean;
  reason: string;
  paymentId?: string;
  nextDueDate?: string;
};

const BASE_URL = "https://api-sandbox.asaas.com/v3";
const LOCK_NAMESPACE = 617302;
const PAID = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);
const SUB_ID = /^sub_[A-Za-z0-9]+$/;

const result = (
  action: BillingPauseTransitionResult["action"],
  reason: string,
  extra: Partial<BillingPauseTransitionResult> = {},
): BillingPauseTransitionResult => ({
  action,
  reason,
  applied: false,
  pending: false,
  ...extra,
});

function sameMoney(a: number, b: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100);
}

function toDate(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === "string" ? value.slice(0, 10) : null;
}

function sameGateway(local: LocalRow, gateway: GatewaySubscription, id: string): boolean {
  return gateway.id === id && gateway.customer === local.asaas_customer_id &&
    gateway.cycle === "MONTHLY" && sameMoney(local.monthly_price, gateway.value);
}

async function requestAsaas<T>(
  method: "GET" | "PUT",
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const apiKey = process.env.ASAAS_API_KEY;
  if (!apiKey) throw new Error("ASAAS_API_KEY nao configurada");
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      access_token: apiKey,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "Serviu API",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Asaas ${method} falhou: HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function getGateway(id: string): Promise<GatewaySubscription> {
  return requestAsaas<GatewaySubscription>("GET", `/subscriptions/${encodeURIComponent(id)}`);
}

async function assertIsolatedContext(client: PgClient, asaasSubscriptionId: string): Promise<void> {
  if (process.env.ASAAS_ENV !== "sandbox" ||
      process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED !== "true") {
    throw new Error("Suspensao exige Sandbox e flag explicita de testes");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(process.env.DB_HOST ?? "")) {
    throw new Error("Suspensao exige PostgreSQL local");
  }

  const db = await client.query<{ db: string }>("SELECT current_database() AS db");
  const databaseName = db.rows[0]?.db;

  // Banco clonado utilizado pelos testes automatizados anteriores.
  if (databaseName === "serviu_access_test") {
    return;
  }

  // Permitir serviu_dev SOMENTE para uma unica assinatura explicitamente
  // autorizada, e apenas no Sandbox. Nenhuma dessas flags e ativada por padrao.
  if (databaseName === "serviu_dev" &&
      process.env.ASAAS_BILLING_PAUSE_ALLOW_DEV_DB === "true" &&
      process.env.ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID === asaasSubscriptionId &&
      /^sub_[A-Za-z0-9]+$/.test(asaasSubscriptionId)) {
    return;
  }

  throw new Error(
    "ABORTADO: escritas permitidas apenas em serviu_access_test ou para assinatura autorizada em serviu_dev (Sandbox)",
  );
}

async function inTransaction<T>(client: PgClient, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const value = await work();
    await client.query("COMMIT");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("[SERVIU PAUSE] Falha no rollback:", rollbackError);
      throw rollbackError;
    }
    throw error;
  }
}

/** Lock de proprietario -> assinatura/checkout -> todos os restaurantes. */
async function readLockedOwner(
  client: PgClient,
  asaasSubscriptionId: string,
): Promise<{ subscription: LocalRow; restaurants: RestaurantRow[] } | null> {
  const owners = await client.query<{ id: string }>(`
    SELECT u.id FROM users u
    JOIN subscriptions s ON s.owner_user_id = u.id
    WHERE s.asaas_subscription_id = $1
    FOR UPDATE OF u
  `, [asaasSubscriptionId]);
  if (owners.rows.length !== 1) return null;

  const subs = await client.query<LocalRow>(`
    SELECT s.id, s.owner_user_id, s.status, s.billing_pause_state,
           s.billing_pause_payment_id, s.billing_restart_due_date,
           s.monthly_price::float AS monthly_price, c.asaas_customer_id
      FROM subscriptions s
      JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id
       AND c.owner_user_id = s.owner_user_id
       AND c.asaas_subscription_id = s.asaas_subscription_id
      JOIN restaurants cr
        ON cr.id = c.restaurant_id AND cr.owner_user_id = s.owner_user_id
     WHERE s.asaas_subscription_id = $1 AND s.owner_user_id = $2
       AND s.status IN ('ACTIVE', 'OVERDUE')
       AND c.status = 'PAID'
       AND c.asaas_customer_id IS NOT NULL
       AND c.asaas_checkout_id IS NOT NULL
     FOR UPDATE OF s, c
  `, [asaasSubscriptionId, owners.rows[0]!.id]);
  if (subs.rows.length !== 1) return null;

  const restaurants = await client.query<RestaurantRow>(`
    SELECT id, status, admin_blocked_at, billing_blocked_at
      FROM restaurants
     WHERE owner_user_id = $1
       AND status IS DISTINCT FROM 'INACTIVE'
     ORDER BY id
     FOR UPDATE
  `, [owners.rows[0]!.id]);
  if (restaurants.rows.length === 0) return null;
  return { subscription: subs.rows[0]!, restaurants: restaurants.rows };
}

function validFinancialBlock(restaurant: RestaurantRow): boolean {
  return restaurant.status === "BLOCKED" && restaurant.billing_blocked_at !== null;
}

/** Persiste a intencao ANTES do PUT, sem manter transacao aberta durante HTTP. */
async function reserveOperation(
  client: PgClient,
  id: string,
  preview: PausePreview,
): Promise<boolean> {
  if ((preview.action !== "PAUSE" && preview.action !== "RESUME") ||
      !preview.paymentId) return false;
  const operation = preview.action;
  return inTransaction(client, async () => {
    const locked = await readLockedOwner(client, id);
    if (!locked || locked.subscription.id !== preview.localSubscriptionId ||
        locked.subscription.billing_pause_state !== preview.localState) return false;

    // Na suspensao, o proprio orquestrador prepara o bloqueio local
    // na MESMA transacao que reserva o evento PAUSE_PENDING.
    // Nao depende de habilitar o enforcement legado em paralelo.
    if (operation === "PAUSE") {
      if (locked.subscription.billing_pause_state !== "RUNNING") return false;
      if (locked.subscription.status === "ACTIVE") {
        const consistent = locked.restaurants.every(r =>
          (r.status === "ACTIVE" && r.admin_blocked_at === null && r.billing_blocked_at === null) ||
          (r.status === "BLOCKED" && r.admin_blocked_at !== null && r.billing_blocked_at === null)
        );
        if (!consistent) return false;
      } else if (locked.subscription.status === "OVERDUE") {
        if (!locked.restaurants.every(validFinancialBlock)) return false;
      } else {
        return false;
      }
    }

    if (operation === "RESUME" && (
      locked.subscription.status !== "OVERDUE" ||
      !locked.restaurants.every(validFinancialBlock) ||
      locked.subscription.billing_pause_state !== "PAUSED" ||
      locked.subscription.billing_pause_payment_id !== preview.paymentId ||
      !preview.nextDueDate
    )) return false;

    const outstanding = await client.query(`
      SELECT id FROM asaas_billing_pause_events
      WHERE subscription_id = $1 AND status = 'PENDING' FOR UPDATE
    `, [locked.subscription.id]);
    if (outstanding.rows.length !== 0) return false;

    const event = await client.query<{ id: string }>(`
      INSERT INTO asaas_billing_pause_events (
        subscription_id, operation, asaas_payment_id,
        gateway_subscription_id, status, requested_next_due_date
      ) VALUES ($1, $2, $3, $4, 'PENDING', $5::date)
      ON CONFLICT (subscription_id, operation, asaas_payment_id) DO NOTHING
      RETURNING id
    `, [locked.subscription.id, operation, preview.paymentId, id,
      operation === "RESUME" ? preview.nextDueDate : null]);
    if (event.rows.length !== 1) return false;

    // Registra a lista imutavel de faturas pre-geradas ANTES de falar com
    // o Asaas. O DELETE individual so acontece apos confirmar INACTIVE.
    if (operation === "PAUSE") {
      const futures = preview.futurePendingPaymentIds ?? [];
      if (new Set(futures).size !== futures.length ||
          futures.some(paymentId => !/^pay_[A-Za-z0-9]+$/.test(paymentId) || paymentId === preview.paymentId)) {
        throw new Error("Lista de faturas futuras invalida");
      }
      for (const paymentId of futures) {
        await client.query(`
          INSERT INTO asaas_future_invoice_cleanup
            (subscription_id, pause_event_id, asaas_payment_id, state)
          VALUES ($1, $2, $3, 'PLANNED')
        `, [locked.subscription.id, event.rows[0]!.id, paymentId]);
      }
    }

    // Somente quando o banco ainda estava ACTIVE: bloquear tudo
    // antes do PUT. Em caso de falha SQL, o evento e os bloqueios
    // sao revertidos juntos pela transacao.
    if (operation === "PAUSE" && locked.subscription.status === "ACTIVE") {
      const subUpdate = await client.query(`
        UPDATE subscriptions SET status = 'OVERDUE', updated_at = NOW()
         WHERE id = $1 AND owner_user_id = $2 AND status = 'ACTIVE'
      `, [locked.subscription.id, locked.subscription.owner_user_id]);
      if (subUpdate.rowCount !== 1) {
        throw new Error("Nao foi possivel marcar assinatura OVERDUE");
      }
      const restUpdate = await client.query(`
        UPDATE restaurants SET status = 'BLOCKED',
          billing_blocked_at = COALESCE(billing_blocked_at, NOW()),
          updated_at = NOW()
         WHERE owner_user_id = $1
           AND status IS DISTINCT FROM 'INACTIVE'
      `, [locked.subscription.owner_user_id]);
      if ((restUpdate.rowCount ?? 0) !== locked.restaurants.length) {
        throw new Error("Nao foi possivel bloquear todos os restaurantes");
      }
    }

    const state = operation === "PAUSE" ? "PAUSE_PENDING" : "RESUME_PENDING";
    await client.query(`
      UPDATE subscriptions
         SET billing_pause_state = $2,
             billing_pause_payment_id = $3,
             billing_restart_due_date = $4::date,
             billing_pause_error = NULL,
             updated_at = NOW()
       WHERE id = $1
    `, [locked.subscription.id, state, preview.paymentId,
      operation === "RESUME" ? preview.nextDueDate : null]);
    return true;
  });
}

async function readPending(client: PgClient, id: string): Promise<{
  local: LocalRow;
  event: PendingEvent;
} | null> {
  const entries = await client.query<LocalRow & PendingEvent>(`
    SELECT s.id, s.owner_user_id, s.status, s.billing_pause_state,
           s.billing_pause_payment_id, s.billing_restart_due_date,
           s.monthly_price::float AS monthly_price, c.asaas_customer_id,
           e.id AS event_id, e.operation, e.asaas_payment_id,
           e.requested_next_due_date
      FROM subscriptions s
      JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id AND c.owner_user_id = s.owner_user_id
       AND c.asaas_subscription_id = s.asaas_subscription_id
       AND c.status = 'PAID'
      JOIN asaas_billing_pause_events e
        ON e.subscription_id = s.id AND e.status = 'PENDING'
     WHERE s.asaas_subscription_id = $1
       AND s.billing_pause_state IN ('PAUSE_PENDING', 'RESUME_PENDING')
  `, [id]);
  if (entries.rows.length !== 1) return null;
  const row = entries.rows[0]! as LocalRow & PendingEvent & { event_id: string };
  return {
    local: row,
    event: {
      id: row.event_id,
      operation: row.operation,
      asaas_payment_id: row.asaas_payment_id,
      requested_next_due_date: toDate(row.requested_next_due_date),
    },
  };
}

async function finishPending(
  client: PgClient,
  id: string,
  expected: PendingEvent,
): Promise<boolean> {
  return inTransaction(client, async () => {
    const locked = await readLockedOwner(client, id);
    if (!locked || !locked.restaurants.every(validFinancialBlock)) return false;
    const { subscription, restaurants } = locked;
    const expectedState = expected.operation === "PAUSE" ? "PAUSE_PENDING" : "RESUME_PENDING";
    if (subscription.billing_pause_state !== expectedState ||
        subscription.billing_pause_payment_id !== expected.asaas_payment_id ||
        subscription.status !== "OVERDUE" ||
        (expected.operation === "RESUME" &&
         toDate(subscription.billing_restart_due_date) !== expected.requested_next_due_date)) {
      return false;
    }

    const event = await client.query<{ id: string }>(`
      SELECT id FROM asaas_billing_pause_events
       WHERE id = $1 AND subscription_id = $2
         AND operation = $3 AND asaas_payment_id = $4
         AND status = 'PENDING' FOR UPDATE
    `, [expected.id, subscription.id, expected.operation, expected.asaas_payment_id]);
    if (event.rows.length !== 1) return false;

    if (expected.operation === "PAUSE") {
      await client.query(`
        UPDATE subscriptions SET billing_pause_state = 'PAUSED',
          billing_paused_at = NOW(), billing_pause_error = NULL, updated_at = NOW()
        WHERE id = $1
      `, [subscription.id]);
    } else {
      if (!expected.requested_next_due_date) return false;
      await client.query(`
        UPDATE subscriptions SET status = 'ACTIVE',
          billing_pause_state = 'RUNNING',
          billing_resumed_at = NOW(),
          billing_last_resume_payment_id = $2,
          billing_restart_due_date = $3::date,
          next_billing_date = $3::date,
          billing_pause_payment_id = NULL,
          billing_pause_error = NULL,
          updated_at = NOW()
        WHERE id = $1
      `, [subscription.id, expected.asaas_payment_id, expected.requested_next_due_date]);
      const updated = await client.query(`
        UPDATE restaurants SET billing_blocked_at = NULL,
          status = CASE WHEN admin_blocked_at IS NOT NULL THEN 'BLOCKED' ELSE 'ACTIVE' END,
          updated_at = NOW()
        WHERE owner_user_id = $1 AND billing_blocked_at IS NOT NULL
      `, [subscription.owner_user_id]);
      if ((updated.rowCount ?? 0) !== restaurants.length) {
        throw new Error("Nem todos os restaurantes foram liberados: rollback");
      }
    }

    await client.query(`
      UPDATE asaas_billing_pause_events
         SET status = 'APPLIED', updated_at = NOW()
       WHERE id = $1
    `, [expected.id]);
    return true;
  });
}

/**
 * Verifica o resultado REMOTO. Se a rede falhar, NAO repete PUT.
 * Uma futura execucao pode confirmar o status e concluir a operacao.
 */
async function reconcilePending(
  client: PgClient,
  id: string,
): Promise<BillingPauseTransitionResult> {
  const pending = await readPending(client, id);
  if (!pending) {
    return result("REVIEW", "Operacao pendente sem evento unico: revisar manualmente", { pending: true });
  }
  const { local, event } = pending;
  let gateway: GatewaySubscription;
  try {
    gateway = await getGateway(id);
  } catch (error) {
    return result("REVIEW", `Nao foi possivel confirmar o Asaas: ${String(error)}`, {
      pending: true,
    });
  }
  if (!sameGateway(local, gateway, id)) {
    return result("REVIEW", "Assinatura remota nao corresponde ao vinculo local", { pending: true });
  }
  const expectedStatus = event.operation === "PAUSE" ? "INACTIVE" : "ACTIVE";
  if (gateway.status !== expectedStatus ||
      (event.operation === "RESUME" &&
       gateway.nextDueDate !== event.requested_next_due_date)) {
    return result("REVIEW", "PUT nao confirmado no Asaas; NAO repetir automaticamente", {
      pending: true,
    });
  }
  if (event.operation === "PAUSE") {
    // Confirmar que faturas futuras do periodo bloqueado foram removidas,
    // sem tocar nas confirmadas. Falhas mantem PAUSE_PENDING e acesso bloqueado.
    try {
      const cleanup = await reconcileFutureInvoicesAfterPause(client, {
        localSubscriptionId: local.id,
        pauseEventId: event.id,
        asaasSubscriptionId: id,
        asaasCustomerId: local.asaas_customer_id,
        expectedAmount: local.monthly_price,
        triggerPaymentId: event.asaas_payment_id,
      });
      if (!cleanup.done) {
        return result("REVIEW", cleanup.reason, { pending: true });
      }
    } catch (error) {
      return result("REVIEW", `Conciliacao de faturas falhou: ${String(error)}`, { pending: true });
    }
  }
  if (event.operation === "RESUME") {
    const payment = await requestAsaas<GatewayPayment>(
      "GET", `/payments/${encodeURIComponent(event.asaas_payment_id)}`,
    );
    if (payment.id !== event.asaas_payment_id ||
        payment.subscription !== id ||
        payment.customer !== gateway.customer ||
        !sameMoney(payment.value, gateway.value) ||
        !PAID.has(payment.status)) {
      return result("REVIEW", "Pagamento de reativacao nao esta confirmado no Asaas", {
        pending: true,
      });
    }
  }
  try {
    const completed = await finishPending(client, id, event);
    if (!completed) {
      return result("REVIEW", "Estado local mudou: finalizacao precisa de revisao", {
        pending: true,
      });
    }
    return result(event.operation, "Asaas confirmado e operacao finalizada no banco autorizado", {
      applied: true,
      paymentId: event.asaas_payment_id,
      ...(event.requested_next_due_date ? { nextDueDate: event.requested_next_due_date } : {}),
    });
  } catch (error) {
    return result("REVIEW", `Asaas confirmado, mas SQL nao finalizou: ${String(error)}`, {
      pending: true,
    });
  }
}

export async function executeAsaasBillingPauseTransition(
  asaasSubscriptionId: string,
  options?: { testToday?: string },
): Promise<BillingPauseTransitionResult> {
  if (!SUB_ID.test(asaasSubscriptionId)) throw new Error("Assinatura Asaas invalida");
  const client = await pool.connect();
  let acquired = false;
  let discard = false;
  try {
    await assertIsolatedContext(client, asaasSubscriptionId);
    if (options?.testToday !== undefined) {
      // Excecao EXCLUSIVA de homologacao: nunca usada por worker ou webhook.
      // Nao habilita alteracao de relogio em ambientes remotos/producao.
      const dbName = await client.query<{ name: string }>("SELECT current_database() AS name");
      const date = options.testToday;
      const parsed = new Date(`${date}T00:00:00.000Z`);
      const nowParts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(new Date());
      const part = (type: string): string => nowParts.find(p => p.type === type)?.value ?? "";
      const today = `${part("year")}-${part("month")}-${part("day")}`;
      const daysAhead = (parsed.getTime() - Date.parse(`${today}T00:00:00.000Z`)) / 86400000;
      if (process.env.ASAAS_BILLING_PAUSE_TEST_CLOCK_ENABLED !== "true" ||
          dbName.rows[0]?.name !== "serviu_dev" ||
          process.env.ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID !== asaasSubscriptionId ||
          !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ||
          !Number.isInteger(daysAhead) || daysAhead < 0 || daysAhead > 7) {
        throw new Error("Data simulada para escrita exige Sandbox, serviu_dev e permissao explicita (maximo 7 dias)");
      }
    }
    const advisory = await client.query<{ acquired: boolean }>(`
      SELECT pg_try_advisory_lock($1::integer, hashtext($2::text)) AS acquired
    `, [LOCK_NAMESPACE, asaasSubscriptionId]);
    if (!advisory.rows[0]?.acquired) {
      return result("REVIEW", "Outra operacao desta assinatura esta acontecendo");
    }
    acquired = true;

    const current = await client.query<{ billing_pause_state: BillingPauseState }>(`
      SELECT billing_pause_state FROM subscriptions WHERE asaas_subscription_id = $1
    `, [asaasSubscriptionId]);
    if (current.rows.length !== 1) return result("REVIEW", "Assinatura local nao encontrada");
    if (["PAUSE_PENDING", "RESUME_PENDING"].includes(current.rows[0]!.billing_pause_state)) {
      return await reconcilePending(client, asaasSubscriptionId);
    }

    const preview = await previewAsaasBillingPause(
      asaasSubscriptionId,
      options?.testToday ? { testToday: options.testToday } : undefined,
    );
    if (options?.testToday && preview.action !== "PAUSE") {
      return result("REVIEW", "Data simulada so autoriza suspensao, nunca reativacao");
    }
    if (preview.action === "NONE" || preview.action === "REVIEW") {
      return result(preview.action, preview.reason);
    }
    if (!preview.paymentId ||
        (preview.action === "RESUME" && !preview.nextDueDate)) {
      return result("REVIEW", "Previa sem identificadores suficientes");
    }

    const reserved = await reserveOperation(client, asaasSubscriptionId, preview);
    if (!reserved) {
      return result("REVIEW", "Banco nao esta pronto para a transicao; nenhuma escrita remota");
    }

    // PUT em assinatura Sandbox. Cobrancas futuras so sao conciliadas
    // no reconcilePending, apos GET confirmar que ficou INACTIVE.
    try {
      const body: Record<string, unknown> = preview.action === "PAUSE"
        ? { status: "INACTIVE", updatePendingPayments: false }
        : { status: "ACTIVE", nextDueDate: preview.nextDueDate, updatePendingPayments: false };
      await requestAsaas<unknown>("PUT", `/subscriptions/${encodeURIComponent(asaasSubscriptionId)}`, body);
    } catch (error) {
      return result("REVIEW", `PUT possivelmente aplicado; reconciliar antes de repetir: ${String(error)}`, {
        pending: true,
        paymentId: preview.paymentId,
      });
    }

    // O GET, e nao somente o HTTP 200 do PUT, confirma o novo estado.
    return await reconcilePending(client, asaasSubscriptionId);
  } finally {
    if (acquired) {
      try {
        const unlocked = await client.query<{ released: boolean }>(`
          SELECT pg_advisory_unlock($1::integer, hashtext($2::text)) AS released
        `, [LOCK_NAMESPACE, asaasSubscriptionId]);
        if (!unlocked.rows[0]?.released) discard = true;
      } catch {
        discard = true;
      }
    }
    client.release(discard);
  }
}
