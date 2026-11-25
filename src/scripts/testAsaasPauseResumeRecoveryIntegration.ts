import { strict as assert } from "node:assert";
import dotenv from "dotenv";

dotenv.config();

// Este script JAMAIS conecta ao serviu_dev ou ao Asaas real.
if (!['localhost', '127.0.0.1', '::1'].includes(process.env.DB_HOST ?? '')) {
  throw new Error('ABORTADO: o teste exige PostgreSQL local');
}
if (process.env.ASAAS_ENV !== 'sandbox') {
  throw new Error('ABORTADO: o teste exige Asaas Sandbox');
}

// Definir ANTES de importar database.ts, que instancia o Pool.
process.env.DB_NAME = 'serviu_access_test';
process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED = 'true';
process.env.ASAAS_BILLING_PAUSE_ALLOW_DEV_DB = 'false';
process.env.ASAAS_BILLING_PAUSE_WORKER_ENABLED = 'false';
process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT = 'false';
process.env.ASAAS_API_KEY = 'MOCK_LOCAL_SEM_REDE';

const OWNER_EMAIL = 'eduardoabreu69@gmail.com';
const TRIGGER = 'pay_integracao018gatilho';
const FUTURES = [
  'pay_integracao018futuraA',
  'pay_integracao018futuraB',
  'pay_integracao018futuraC',
] as const;
const PREVIOUS_PAID = 'pay_integracao018paga';

type SavedSubscription = {
  id: string; owner_user_id: string; asaas_subscription_id: string;
  asaas_customer_id: string; monthly_price: number; status: string;
  updated_at: Date; next_billing_date: Date | string | null;
  billing_pause_state: string; billing_paused_at: Date | null;
  billing_pause_payment_id: string | null; billing_resumed_at: Date | null;
  billing_last_resume_payment_id: string | null;
  billing_restart_due_date: Date | string | null;
  billing_pause_error: string | null;
};
type SavedRestaurant = {
  id: string; name: string; status: string;
  admin_blocked_at: Date | null; billing_blocked_at: Date | null;
  updated_at: Date;
};

type RemoteStatus = 'PENDING' | 'OVERDUE' | 'RECEIVED' | 'DELETED' | 'CONFIRMED';
type RemotePayment = {
  id: string; subscription: string; customer: string; value: number;
  dueDate: string; status: RemoteStatus;
};

function todayBrazil(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', year: 'numeric',
    month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function shift(days: number): string {
  const d = Date.parse(`${todayBrazil()}T00:00:00Z`);
  return new Date(d + days * 86400000).toISOString().slice(0, 10);
}
function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}

async function run(): Promise<void> {
  const { pool } = await import('../database/database.js');
  const { executeAsaasBillingPauseTransition } = await import(
    '../services/asaas/asaasBillingPauseTransitionService.js'
  );
  const originalFetch = globalThis.fetch;
  let original: SavedSubscription | undefined;
  let originalRestaurants: SavedRestaurant[] = [];
  let changed = false;
  try {
    const db = await pool.query<{ db: string }>('SELECT current_database() AS db');
    assert.equal(db.rows[0]?.db, 'serviu_access_test', 'Banco incorreto!');
    for (const table of ['asaas_future_invoice_cleanup', 'asaas_billing_pause_events']) {
      const found = await pool.query<{ name: string | null }>(
        'SELECT to_regclass($1) AS name', [`public.${table}`],
      );
      assert.ok(found.rows[0]?.name, `Falta tabela ${table}. Confira a migration 018.`);
    }

    const sub = await pool.query<SavedSubscription>(`
      SELECT s.id, s.owner_user_id, s.asaas_subscription_id,
             c.asaas_customer_id, s.monthly_price::float AS monthly_price,
             s.status, s.updated_at, s.next_billing_date,
             s.billing_pause_state, s.billing_paused_at,
             s.billing_pause_payment_id, s.billing_resumed_at,
             s.billing_last_resume_payment_id, s.billing_restart_due_date,
             s.billing_pause_error
        FROM subscriptions s
        JOIN users u ON u.id = s.owner_user_id
        JOIN asaas_checkout_sessions c ON c.subscription_id = s.id
          AND c.owner_user_id = s.owner_user_id
          AND c.asaas_subscription_id = s.asaas_subscription_id
          AND c.status = 'PAID'
       WHERE u.email = $1 AND s.status <> 'CANCELED'
    `, [OWNER_EMAIL]);
    assert.equal(sub.rows.length, 1, 'Esperada exatamente uma assinatura de teste');
    original = sub.rows[0]!;
    const s = original;
    assert.equal(s.status, 'ACTIVE');
    assert.equal(s.billing_pause_state, 'RUNNING');

    const restaurants = await pool.query<SavedRestaurant>(`
      SELECT id, name, status, admin_blocked_at, billing_blocked_at, updated_at
        FROM restaurants WHERE owner_user_id = $1 ORDER BY id
    `, [s.owner_user_id]);
    originalRestaurants = restaurants.rows;
    assert.equal(restaurants.rows.length, 2, 'Esperados dois restaurantes no banco clonado');
    assert.ok(restaurants.rows.every(r =>
      r.status === 'ACTIVE' && r.admin_blocked_at === null && r.billing_blocked_at === null,
    ), 'Os restaurantes precisam estar ACTIVE para o teste');
    assert.ok(restaurants.rows.some(r => r.name === 'teste v1'));

    const pending = await pool.query<{ count: number }>(`
      SELECT COUNT(*)::integer AS count
        FROM asaas_billing_pause_events
       WHERE subscription_id = $1 AND status = 'PENDING'
    `, [s.id]);
    assert.equal(pending.rows[0]?.count, 0, 'Existe transição pendente no banco isolado');
    const existing = await pool.query<{ count: number }>(`
      SELECT COUNT(*)::integer AS count
        FROM asaas_billing_pause_events
       WHERE subscription_id = $1 AND asaas_payment_id = $2
    `, [s.id, TRIGGER]);
    assert.equal(existing.rows[0]?.count, 0, 'Este gatilho de teste já existe');

    let gatewayStatus: 'ACTIVE' | 'INACTIVE' = 'ACTIVE';
    let nextDueDate = shift(90);
    const remote = new Map<string, RemotePayment>([
      [PREVIOUS_PAID, { id: PREVIOUS_PAID, subscription: s.asaas_subscription_id,
        customer: s.asaas_customer_id, value: s.monthly_price,
        dueDate: shift(-60), status: 'CONFIRMED' }],
      [TRIGGER, { id: TRIGGER, subscription: s.asaas_subscription_id,
        customer: s.asaas_customer_id, value: s.monthly_price,
        dueDate: shift(-20), status: 'OVERDUE' }],
      ...FUTURES.map((id, i) => [id, {
        id, subscription: s.asaas_subscription_id,
        customer: s.asaas_customer_id, value: s.monthly_price,
        dueDate: shift(15 + i * 30), status: 'PENDING' as RemoteStatus,
      }] as const),
    ]);
    const calls = { put: 0, del: [] as string[] };
    let timeoutAfterFirstDelete = true;
    let timeoutAfterResumePut = true;
    const subPath = `/v3/subscriptions/${s.asaas_subscription_id}`;

    // Impede QUALQUER acesso real à rede, mesmo que por erro de código.
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://api-sandbox.asaas.com', 'Rede inesperada');
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (url.pathname === subPath && method === 'GET') {
        return json({ id: s.asaas_subscription_id, customer: s.asaas_customer_id,
          cycle: 'MONTHLY', value: s.monthly_price,
          status: gatewayStatus, nextDueDate });
      }
      if (url.pathname === `${subPath}/payments` && method === 'GET') {
        return json({ data: [...remote.values()], hasMore: false });
      }
      if (url.pathname === subPath && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as {
          status: 'ACTIVE' | 'INACTIVE'; nextDueDate?: string;
          updatePendingPayments?: boolean;
        };
        assert.equal(body.updatePendingPayments, false);
        assert.ok(body.status === 'ACTIVE' || body.status === 'INACTIVE');
        gatewayStatus = body.status;
        if (body.status === 'ACTIVE') {
          assert.ok(body.nextDueDate);
          nextDueDate = body.nextDueDate!;
        }
        calls.put++;
        if (body.status === 'ACTIVE' && timeoutAfterResumePut) {
          timeoutAfterResumePut = false;
          throw new Error('Timeout simulado APOS PUT de reativacao');
        }
        return json({ id: s.asaas_subscription_id, status: gatewayStatus });
      }
      if (url.pathname.startsWith('/v3/payments/')) {
        const paymentId = decodeURIComponent(url.pathname.split('/').at(-1)!);
        const p = remote.get(paymentId);
        assert.ok(p, `Cobrança inexistente: ${paymentId}`);
        if (method === 'GET') return json(p);
        if (method === 'DELETE') {
          assert.ok(FUTURES.includes(paymentId as typeof FUTURES[number]),
            'Proibido cancelar pagamento que não seja futuro');
          assert.equal(gatewayStatus, 'INACTIVE', 'Suspender assinatura antes do DELETE');
          calls.del.push(paymentId);
          p.status = 'DELETED';
          if (timeoutAfterFirstDelete) {
            timeoutAfterFirstDelete = false;
            throw new Error('Timeout simulado APÓS o primeiro DELETE');
          }
          return json({ deleted: true });
        }
      }
      throw new Error(`HTTP mock inesperado: ${method} ${url.pathname}`);
    };

    console.log('[1/8] PostgreSQL isolado e Asaas mockado, sem rede.');
    changed = true;
    await pool.query(`
      UPDATE restaurants
         SET status = 'BLOCKED', admin_blocked_at = NOW(), updated_at = NOW()
       WHERE owner_user_id = $1 AND name = 'teste v1'
    `, [s.owner_user_id]);

    const first = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(first.action, 'REVIEW');
    assert.equal(first.pending, true);
    assert.equal(gatewayStatus, 'INACTIVE');
    assert.equal(calls.put, 1);
    assert.deepEqual(calls.del, [FUTURES[0]]);
    const state1 = await pool.query<{ status: string; billing_pause_state: string }>(
      'SELECT status, billing_pause_state FROM subscriptions WHERE id = $1', [s.id],
    );
    assert.equal(state1.rows[0]?.status, 'OVERDUE');
    assert.equal(state1.rows[0]?.billing_pause_state, 'PAUSE_PENDING');
    const blocked = await pool.query<{ name: string; status: string; billing_blocked_at: Date | null; admin_blocked_at: Date | null }>(`
      SELECT name, status, billing_blocked_at, admin_blocked_at
        FROM restaurants WHERE owner_user_id = $1 ORDER BY name
    `, [s.owner_user_id]);
    assert.ok(blocked.rows.every(r => r.status === 'BLOCKED' && r.billing_blocked_at !== null));
    assert.ok(blocked.rows.find(r => r.name === 'teste v1')?.admin_blocked_at);
    console.log('[2/8] PAUSE_PENDING e 2 restaurantes bloqueados; timeout após 1 DELETE.');

    const auditPending = await pool.query<{ state: string; asaas_payment_id: string }>(`
      SELECT state, asaas_payment_id
        FROM asaas_future_invoice_cleanup
       WHERE subscription_id = $1 ORDER BY id
    `, [s.id]);
    assert.equal(auditPending.rows.length, FUTURES.length);
    assert.equal(auditPending.rows.filter(x => x.state === 'DELETE_REQUESTED').length, 1);
    assert.equal(auditPending.rows.filter(x => x.state === 'PLANNED').length, 2);
    console.log('[3/8] 3 faturas com auditoria; 1 DELETE incerto e 2 planejados.');

    const recovered = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(recovered.action, 'PAUSE');
    assert.equal(recovered.applied, true);
    assert.equal(calls.put, 1, 'Não repetir PUT na recuperação');
    assert.equal(calls.del.length, FUTURES.length, 'Não repetir DELETE após timeout');
    assert.ok(FUTURES.every(id => remote.get(id)?.status === 'DELETED'));
    const pausedState = await pool.query<{ billing_pause_state: string }>(
      'SELECT billing_pause_state FROM subscriptions WHERE id = $1', [s.id],
    );
    assert.equal(pausedState.rows[0]?.billing_pause_state, 'PAUSED');
    const auditApplied = await pool.query<{ state: string; gateway_status: string }>(`
      SELECT state, gateway_status
        FROM asaas_future_invoice_cleanup
       WHERE subscription_id = $1 ORDER BY id
    `, [s.id]);
    assert.equal(auditApplied.rows.length, FUTURES.length);
    assert.ok(auditApplied.rows.every(x => x.state === 'APPLIED' && x.gateway_status === 'DELETED'));
    assert.equal(remote.get(TRIGGER)?.status, 'OVERDUE');
    assert.equal(remote.get(PREVIOUS_PAID)?.status, 'CONFIRMED');
    console.log('[4/8] Recuperação concluída: PAUSED; 3 futuras removidas; pagas preservadas.');

    const repeat = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(repeat.action, 'NONE');
    assert.equal(calls.put, 1);
    assert.equal(calls.del.length, FUTURES.length);
    console.log('[5/8] Execução repetida não reenviou PUT nem DELETE.');

    const trigger = remote.get(TRIGGER)!;
    trigger.status = 'RECEIVED';
    const firstResume = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(firstResume.action, 'REVIEW');
    assert.equal(firstResume.pending, true);
    assert.equal(calls.put, 2, 'PUT RESUME enviado uma unica vez');
    assert.equal(gatewayStatus, 'ACTIVE', 'PUT aplicado remotamente antes do timeout');
    const resumePending = await pool.query<{ status: string; billing_pause_state: string }>(
      'SELECT status, billing_pause_state FROM subscriptions WHERE id = $1', [s.id],
    );
    assert.equal(resumePending.rows[0]?.status, 'OVERDUE');
    assert.equal(resumePending.rows[0]?.billing_pause_state, 'RESUME_PENDING');
    const stillBlocked = await pool.query<{ status: string; billing_blocked_at: Date | null }>(
      'SELECT status, billing_blocked_at FROM restaurants WHERE owner_user_id = $1', [s.owner_user_id],
    );
    assert.ok(stillBlocked.rows.every(r => r.status === 'BLOCKED' && r.billing_blocked_at !== null));
    console.log('[6/8] Timeout na reativacao: RESUME_PENDING e acesso permanece bloqueado.');

    const resumed = await executeAsaasBillingPauseTransition(s.asaas_subscription_id);
    assert.equal(resumed.action, 'RESUME');
    assert.equal(resumed.applied, true);
    assert.equal(calls.put, 2, 'Nao repetir PUT de reativacao apos timeout');
    assert.equal(gatewayStatus, 'ACTIVE');
    console.log('[7/8] Recuperacao RESUME_PENDING sem repetir PUT no gateway.');
    const after = await pool.query<{ status: string; billing_pause_state: string }>(
      'SELECT status, billing_pause_state FROM subscriptions WHERE id = $1', [s.id],
    );
    assert.equal(after.rows[0]?.status, 'ACTIVE');
    assert.equal(after.rows[0]?.billing_pause_state, 'RUNNING');
    const afterRestaurants = await pool.query<{ name: string; status: string; billing_blocked_at: Date | null; admin_blocked_at: Date | null }>(`
      SELECT name, status, billing_blocked_at, admin_blocked_at
        FROM restaurants WHERE owner_user_id = $1 ORDER BY name
    `, [s.owner_user_id]);
    assert.ok(afterRestaurants.rows.every(r => r.billing_blocked_at === null));
    assert.equal(afterRestaurants.rows.find(r => r.name === 'eduu')?.status, 'ACTIVE');
    assert.equal(afterRestaurants.rows.find(r => r.name === 'teste v1')?.status, 'BLOCKED');
    assert.ok(afterRestaurants.rows.find(r => r.name === 'teste v1')?.admin_blocked_at);
    const auditEvents = await pool.query<{ operation: string; status: string }>(`
      SELECT operation, status FROM asaas_billing_pause_events
       WHERE subscription_id = $1 AND asaas_payment_id = $2 ORDER BY id
    `, [s.id, TRIGGER]);
    assert.deepEqual(auditEvents.rows.map(x => x.operation), ['PAUSE', 'RESUME']);
    assert.ok(auditEvents.rows.every(x => x.status === 'APPLIED'));
    console.log(`[8/8] Reativacao e novo ciclo ${nextDueDate}; MASTER preservado.`);
    console.log('TESTE DE RECUPERACAO PAUSE/RESUME APROVADO (PostgreSQL de teste e Asaas mockado).');
  } finally {
    globalThis.fetch = originalFetch;
    if (changed && original) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`
          DELETE FROM asaas_future_invoice_cleanup
           WHERE subscription_id = $1 AND pause_event_id IN (
             SELECT id FROM asaas_billing_pause_events
              WHERE subscription_id = $1 AND asaas_payment_id = $2
           )
        `, [original.id, TRIGGER]);
        await client.query(`
          DELETE FROM asaas_billing_pause_events
           WHERE subscription_id = $1 AND asaas_payment_id = $2
        `, [original.id, TRIGGER]);
        for (const r of originalRestaurants) {
          await client.query(`
            UPDATE restaurants
               SET status = $2, admin_blocked_at = $3,
                   billing_blocked_at = $4, updated_at = $5
             WHERE id = $1
          `, [r.id, r.status, r.admin_blocked_at, r.billing_blocked_at, r.updated_at]);
        }
        await client.query(`
          UPDATE subscriptions SET status = $2, updated_at = $3,
            next_billing_date = $4, billing_pause_state = $5,
            billing_paused_at = $6, billing_pause_payment_id = $7,
            billing_resumed_at = $8, billing_last_resume_payment_id = $9,
            billing_restart_due_date = $10, billing_pause_error = $11
          WHERE id = $1
        `, [original.id, original.status, original.updated_at,
          original.next_billing_date, original.billing_pause_state,
          original.billing_paused_at, original.billing_pause_payment_id,
          original.billing_resumed_at, original.billing_last_resume_payment_id,
          original.billing_restart_due_date, original.billing_pause_error]);
        await client.query('COMMIT');
        console.log('Dados originais restaurados no banco de testes.');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('ATENÇÃO: restauração falhou. Verifique serviu_access_test:', error);
        process.exitCode = 1;
      } finally {
        client.release();
      }
    }
    // database.ts contém uma conexão de teste que não é liberada ao Pool.
    // Encerra após executar a restauração, como nos scripts locais anteriores.
    setImmediate(() => process.exit(process.exitCode ?? 0));
  }
}

run().catch(error => {
  console.error('TESTE DE RECUPERACAO FALHOU:', error);
  process.exitCode = 1;
});
