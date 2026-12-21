import type { PoolClient } from "pg";
import { AppError } from "../../utils/AppError.js";
import { asaasRequest } from "./asaasClient.js";
import { withPixPilotOwnerLock } from "./asaasPixMonthlyOnboardingService.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGIN = "SERVIU_PIX_MONTHLY_V1";
const conflict = (message: string) => new AppError(message, 409);
const unpaid = (status: string) => ["PENDING", "OVERDUE", "DELETED"].includes(status);
type Meta = {
  origin?: string; stage?: string; initialPlanId?: string;
  pixRenewalAppliedAt?: string; pixCancellationRequestedAt?: string;
  pixCancellationConfirmedAt?: string;
};
type Subscription = {
  id: string; status: string; amount: string; due: string; asaas_subscription_id: string | null;
};
type Payment = {
  id: string; owner_user_id: string; subscription_id: string; status: string;
  amount: string; due: string; paid_at: Date | null;
  gateway_provider: string; gateway_payment_id: string | null;
  gateway_status: string | null; gateway_response: Meta | null;
};
type Binding = { p: Payment; s: Subscription; customer: string; gateway: string; already: boolean };
type Remote = {
  id: string; customer: string; billingType: string; externalReference?: string | null;
  dueDate: string; value: number; status: string; deleted?: boolean;
  subscription?: string | null; checkoutSession?: string | null; installment?: string | null;
  paymentDate?: string | null; clientPaymentDate?: string | null; confirmedDate?: string | null;
};
function cents(raw: unknown): number | null {
  if ((typeof raw !== "string" && typeof raw !== "number") || !/^\d+(?:\.\d{1,2})?$/.test(String(raw))) return null;
  const [a,b=""] = String(raw).split(".");
  const n = Number(a) * 100 + Number(b.padEnd(2, "0"));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
async function tx<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Lock order shared by the renewal and webhook services. No SQL transaction spans HTTP.
async function readLocked(client: PoolClient, owner: string, paymentId: string): Promise<Binding> {
  const u = await client.query<{asaas_customer_id: string | null}>(
    "SELECT asaas_customer_id FROM users WHERE id=$1 AND role='RESTAURANT_OWNER' FOR UPDATE", [owner],
  );
  const customer = u.rows[0]?.asaas_customer_id;
  if (u.rowCount !== 1 || !customer || !/^cus_[A-Za-z0-9_]+$/.test(customer)) throw conflict("Cliente PIX não identificado");
  const otherCustomer = await client.query("SELECT 1 FROM users WHERE asaas_customer_id=$1 AND id<>$2 LIMIT 1", [customer,owner]);
  if (otherCustomer.rowCount) throw conflict("Cliente compartilhado; consulte o suporte");
  const result = await client.query<Subscription>(`
    SELECT s.id,s.status,s.monthly_price::text AS amount,s.next_billing_date::text AS due,s.asaas_subscription_id
    FROM subscriptions s
    JOIN payments p ON p.subscription_id=s.id AND p.owner_user_id=s.owner_user_id
    WHERE s.owner_user_id=$1 AND p.id=$2 FOR UPDATE OF s
  `, [owner,paymentId]);
  const s = result.rows[0];
  if (result.rowCount !== 1 || !s || s.asaas_subscription_id !== null) throw conflict("Contratação PIX não encontrada");
  const rows = await client.query<Payment>(`
    SELECT id,owner_user_id,subscription_id,status,amount::text,due_date::text AS due,
           paid_at,gateway_provider,gateway_payment_id,gateway_status,gateway_response
    FROM payments WHERE subscription_id=$1 FOR UPDATE
  `, [s.id]);
  const p = rows.rows[0];
  // Exactly the initial, unpaid PIX; never a renewal or a legacy/card payment.
  if (rows.rowCount !== 1 || !p || p.id !== paymentId || p.owner_user_id !== owner ||
      p.subscription_id !== s.id || p.paid_at !== null || p.gateway_provider !== "ASAAS" ||
      p.gateway_response?.origin !== ORIGIN || p.gateway_response.stage !== "LINKED" ||
      !UUID.test(p.gateway_response.initialPlanId ?? "") || p.gateway_response.pixRenewalAppliedAt ||
      !p.gateway_payment_id || !/^pay_[A-Za-z0-9_]+$/.test(p.gateway_payment_id) ||
      p.due !== s.due || cents(p.amount) === null || cents(p.amount) !== cents(s.amount) ||
      !["PENDING","OVERDUE","CANCELED"].includes(p.status) ||
      (p.gateway_status !== null && !unpaid(p.gateway_status))) {
    throw conflict("Somente a contratação PIX inicial ainda não paga pode ser cancelada");
  }
  const already = s.status === "CANCELED" && p.status === "CANCELED" &&
    Boolean(p.gateway_response.pixCancellationConfirmedAt);
  if (!already) {
    if (s.status !== "PENDING") throw conflict("Assinatura já contratada; não é possível cancelar o checkout");
    const active = await client.query("SELECT id FROM subscriptions WHERE owner_user_id=$1 AND status<>'CANCELED' FOR UPDATE", [owner]);
    if (active.rowCount !== 1 || active.rows[0]?.id !== s.id) throw conflict("Assinatura ambígua; consulte o suporte");
    const card = await client.query("SELECT 1 FROM asaas_checkout_sessions WHERE owner_user_id=$1 AND status IN ('CREATING','PENDING','PAID','EXPIRED') LIMIT 1", [owner]);
    if (card.rowCount) throw conflict("Checkout de cartão conflitante; consulte o suporte");
  }
  return {p,s,customer,gateway:p.gateway_payment_id,already};
}
function same(before: Binding, now: Binding) {
  if (before.p.id !== now.p.id || before.s.id !== now.s.id || before.gateway !== now.gateway ||
      before.customer !== now.customer || before.p.amount !== now.p.amount || before.p.due !== now.p.due ||
      before.p.gateway_response?.initialPlanId !== now.p.gateway_response?.initialPlanId) {
    throw conflict("Dados da contratação mudaram; consulte novamente");
  }
}
function assertRemote(remote: Remote, b: Binding) {
  if (!remote || remote.id !== b.gateway || remote.customer !== b.customer ||
      remote.externalReference !== b.p.id || remote.billingType !== "PIX" ||
      remote.subscription || remote.checkoutSession || remote.installment ||
      remote.dueDate !== b.p.due || cents(remote.value) !== cents(b.p.amount)) {
    throw conflict("A cobrança no Asaas não corresponde à contratação");
  }
  if (!unpaid(remote.status) || remote.paymentDate || remote.clientPaymentDate || remote.confirmedDate) {
    throw conflict("Pagamento já confirmado ou em situação de revisão; não pode ser cancelado");
  }
}
const deleted = (remote: Remote) => remote.deleted === true || remote.status === "DELETED";

/** Only the authorized sandbox pilot; cancellation is never a refund. */
export async function cancelOwnerInitialPixCheckout(owner: string, paymentId: string) {
  if (!UUID.test(paymentId)) throw new AppError("Identificador de cobrança inválido", 400);
  return withPixPilotOwnerLock(owner, async client => {
    const first = await tx(client, () => readLocked(client,owner,paymentId));
    if (first.already) return {status:"CANCELED" as const,payment_id:paymentId};
    const path = `/payments/${encodeURIComponent(first.gateway)}`;
    const remote = await asaasRequest<Remote>(path,{method:"GET"});
    assertRemote(remote,first);
    // Production never retries an uncertain DELETE; only an already-deleted
    // remote proof permits local finalization on a subsequent invocation.
    if(process.env.ASAAS_ENV==='production'&&first.p.gateway_response?.pixCancellationRequestedAt&&!deleted(remote))
      throw conflict("Cancelamento anterior inconclusivo; nao repetir DELETE");

    // Persist intent before deletion; a timeout never offers an old QR or a new checkout.
    await tx(client, async () => {
      const fresh = await readLocked(client,owner,paymentId);
      same(first,fresh);
      if (fresh.already) throw conflict("Contratação atualizada; consulte novamente");
      if (!fresh.p.gateway_response?.pixCancellationRequestedAt) {
        const claim = await client.query(`
          UPDATE payments SET gateway_response=COALESCE(gateway_response,'{}'::jsonb) ||
            jsonb_build_object('pixCancellationRequestedAt',NOW()::text), updated_at=NOW()
          WHERE id=$1 AND owner_user_id=$2
        `,[paymentId,owner]);
        if (claim.rowCount!==1) throw conflict("Não foi possível registrar o cancelamento");
      }
    });

    if (!deleted(remote)) {
      // DELETE only a verified open charge. The remote response is not enough by itself.
      const result = await asaasRequest<{id?:string;deleted?:boolean}>(path,{method:"DELETE"});
      if (result?.id !== first.gateway || result.deleted !== true) throw conflict("Cancelamento não confirmado pelo Asaas; atualize e tente novamente");
    }
    // Also supports explicit retry after a deletion timeout when GET proves it was removed.
    const proof = await asaasRequest<Remote>(path,{method:"GET"});
    assertRemote(proof,first);
    if (!deleted(proof)) throw conflict("O Asaas ainda não confirmou o cancelamento; não inicie outro pagamento");

    await tx(client, async () => {
      const fresh = await readLocked(client,owner,paymentId);
      same(first,fresh);
      if (fresh.already) return;
      if (!fresh.p.gateway_response?.pixCancellationRequestedAt) throw conflict("Cancelamento sem registro de solicitação");
      const p = await client.query(`
        UPDATE payments SET status='CANCELED',gateway_status='DELETED',
          gateway_response=COALESCE(gateway_response,'{}'::jsonb) ||
            jsonb_build_object('pixCancellationConfirmedAt',NOW()::text),
          gateway_updated_at=NOW(),updated_at=NOW()
        WHERE id=$1 AND owner_user_id=$2 AND paid_at IS NULL
          AND status IN ('PENDING','OVERDUE','CANCELED')
      `,[paymentId,owner]);
      if (p.rowCount!==1) throw conflict("Pagamento mudou durante o cancelamento");
      const sub = await client.query(`
        UPDATE subscriptions SET status='CANCELED',updated_at=NOW()
        WHERE id=$1 AND owner_user_id=$2 AND status='PENDING' AND asaas_subscription_id IS NULL
      `,[first.s.id,owner]);
      if (sub.rowCount!==1) throw conflict("Assinatura mudou durante o cancelamento");
    });
    return {status:"CANCELED" as const,payment_id:paymentId};
  });
}
