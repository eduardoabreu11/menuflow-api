import type { PoolClient } from "pg";
import {
  reconcileFutureInvoicesAfterPause,
} from "../services/asaas/asaasFutureInvoiceCleanupService.js";

const originalFetch = globalThis.fetch;
const previousEnv = process.env.ASAAS_ENV;
const previousEnabled = process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED;
const previousKey = process.env.ASAAS_API_KEY;
process.env.ASAAS_ENV = "sandbox";
process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED = "true";
process.env.ASAAS_API_KEY = "chave-ficticia-de-teste";

const sub = "sub_mockfuture123";
const customer = "cus_mock123";
const trigger = "pay_trigger123";
const future1 = "pay_future123";
const future2 = "pay_future456";
const amount = 19.9;
type Stage = "PLANNED" | "DELETE_REQUESTED" | "APPLIED" | "REVIEW";
type Item = { id: string; asaas_payment_id: string; original_due_date: string | null; state: Stage };
const states = new Map<string, string>();
const items: Item[] = [
  { id: "1", asaas_payment_id: future1, original_due_date: null, state: "PLANNED" },
  { id: "2", asaas_payment_id: future2, original_due_date: null, state: "PLANNED" },
];
const dates = new Map([[trigger, "2026-11-01"], [future1, "2026-12-01"], [future2, "2027-01-01"]]);
let deleteCalls: string[] = [];
let failureMode: "none" | "after" | "before" = "none";

function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Teste falhou: ${message}`);
}
function response(obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });
}
function snapshot(id: string): Record<string, unknown> {
  return {
    id, subscription: sub, customer, value: amount,
    dueDate: dates.get(id), status: states.get(id),
  };
}
const db = {
  async query(sql: string, args: unknown[] = []) {
    if (sql.includes("SELECT id, asaas_payment_id, original_due_date, state")) {
      return { rows: items.map(item => ({ ...item })), rowCount: items.length };
    }
    if (sql.includes("UPDATE asaas_future_invoice_cleanup")) {
      const id = String(args[0]);
      const item = items.find(row => row.id === id);
      if (!item) throw new Error("Linha de auditoria inexistente");
      if (sql.includes("SET state = 'DELETE_REQUESTED'")) {
        if (item.state !== "PLANNED") return { rows: [], rowCount: 0 };
        item.state = "DELETE_REQUESTED";
        item.original_due_date = String(args[1]);
      } else {
        item.state = args[1] as Stage;
      }
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`SQL de teste inesperado: ${sql}`);
  },
} as unknown as PoolClient;

const ctx = {
  localSubscriptionId: "local-uuid-test",
  pauseEventId: "pause-id-test",
  asaasSubscriptionId: sub,
  asaasCustomerId: customer,
  expectedAmount: amount,
  triggerPaymentId: trigger,
};

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  check(url.hostname === "api-sandbox.asaas.com", "Somente Sandbox pode ser chamado");
  const method = init?.method ?? "GET";
  if (method === "GET" && url.pathname.endsWith(`/subscriptions/${sub}/payments`)) {
    return response({ data: [trigger, future1, future2].map(snapshot), hasMore: false });
  }
  if (method === "GET" && url.pathname.startsWith("/v3/payments/")) {
    return response(snapshot(url.pathname.split("/").at(-1)!));
  }
  if (method === "DELETE" && url.pathname.startsWith("/v3/payments/")) {
    const id = url.pathname.split("/").at(-1)!;
    deleteCalls.push(id);
    check(id !== trigger, "Fatura atrasada nao pode ser excluida");
    if (failureMode === "before") throw new Error("Timeout antes do DELETE simulado");
    states.set(id, "DELETED");
    if (failureMode === "after") throw new Error("Timeout depois do DELETE simulado");
    return response({ deleted: true });
  }
  throw new Error(`HTTP inesperado: ${method} ${url.pathname}`);
};

async function main(): Promise<void> {
try {
  states.set(trigger, "OVERDUE");
  states.set(future1, "PENDING");
  states.set(future2, "PENDING");
  let outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(outcome.done && outcome.removed === 2, "Duas futuras devem ser removidas");
  check(deleteCalls.length === 2 && items.every(x => x.state === "APPLIED"), "Auditoria de ambas aplicada");
  console.log("[OK] Duas cobranças futuras removidas; fatura atrasada preservada");

  outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(outcome.done && deleteCalls.length === 2, "Repeticao nao pode reenviar DELETE");
  console.log("[OK] Reprocessamento idempotente");

  // Quando uma fatura foi confirmada, nenhuma das abertas pode ser removida.
  items.forEach(x => { x.state = "PLANNED"; x.original_due_date = null; });
  states.set(future1, "PENDING");
  states.set(future2, "CONFIRMED");
  deleteCalls = [];
  outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(!outcome.done && deleteCalls.length === 0, "Nao excluir com uma futura CONFIRMED");
  console.log("[OK] Fatura confirmada interrompe exclusao das demais");

  // Timeout apos sucesso: GET confirma DELETED e nunca repete DELETE.
  items.forEach(x => { x.state = "PLANNED"; x.original_due_date = null; });
  states.set(future1, "PENDING");
  states.set(future2, "PENDING");
  deleteCalls = [];
  failureMode = "after";
  outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(!outcome.done && deleteCalls.length === 1 && items[0]!.state === "DELETE_REQUESTED", "Timeout deve ficar pendente");
  failureMode = "none";
  outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(outcome.done && deleteCalls.length === 2, "Nao repetir DELETE apos timeout com sucesso remoto");
  console.log("[OK] Timeout apos remocao recuperado sem duplicar DELETE");

  // Timeout antes do Asaas receber: na volta, PENDING exige revisao.
  items.forEach(x => { x.state = "PLANNED"; x.original_due_date = null; });
  states.set(future1, "PENDING");
  states.set(future2, "PENDING");
  deleteCalls = [];
  failureMode = "before";
  outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(!outcome.done && deleteCalls.length === 1, "Timeout deve ficar inconclusivo");
  failureMode = "none";
  outcome = await reconcileFutureInvoicesAfterPause(db, ctx);
  check(!outcome.done && deleteCalls.length === 1, "Nao repetir DELETE com resultado incerto");
  console.log("[OK] Timeout antes da remocao exige revisao, sem repetir DELETE");

  console.log("TESTES DE CONCILIACAO DE FATURAS FUTURAS PASSARAM (sem rede nem PostgreSQL real)");
} finally {
  globalThis.fetch = originalFetch;
  if (previousEnv === undefined) delete process.env.ASAAS_ENV;
  else process.env.ASAAS_ENV = previousEnv;
  if (previousEnabled === undefined) delete process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED;
  else process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED = previousEnabled;
  if (previousKey === undefined) delete process.env.ASAAS_API_KEY;
  else process.env.ASAAS_API_KEY = previousKey;
}

}

main().catch(error => { console.error(error); process.exitCode = 1; });
