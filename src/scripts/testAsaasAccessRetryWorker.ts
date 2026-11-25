import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

type Scenario = {
  name: string;
  env?: Record<string, string>;
  db?: string;
  shared?: boolean;
  candidates?: Array<{ local_payment_id: string; billing_pause_state: string }>;
  webhookFails?: boolean;
  expectedRetries: number;
  expectedRecoveryCalls?: number;
};

const file = resolve(process.cwd(), "src/scripts/asaasWebhookRecoveryWorker.ts");
const source = readFileSync(file, "utf8");
const importsRemoved = source.replace(/^import\s+(?:[\s\S]*?)\s+from\s+["'][^"']+["'];\s*/gm, "");
if (importsRemoved.includes(' from "') || importsRemoved.includes(' from \'')) {
  throw new Error("Nao foi possivel isolar todos os imports do worker; teste abortado");
}
const compiled = ts.transpileModule(importsRemoved, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  reportDiagnostics: true,
});
const diagnostics = (compiled.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error);
if (diagnostics.length) throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
  getCanonicalFileName: x => x,
  getCurrentDirectory: () => process.cwd(),
  getNewLine: () => "\n",
}));
if (/\bimport\s|\bexport\s/.test(compiled.outputText)) {
  throw new Error("Worker contem imports/exports que o teste nao consegue isolar");
}
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>;
const run = new AsyncFunction(
  "pool", "Pool", "recoverPendingAsaasWebhooks", "reviewAsaasAccessAfterPayment", "process", "console",
  compiled.outputText,
);

const defaults = {
  ASAAS_ENV: "sandbox",
  DB_HOST: "localhost",
  DB_PORT: "5432",
  ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED: "true",
  ASAAS_BILLING_ACCESS_RETRY_ENABLED: "true",
  ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID: "sub_TEST123",
};

async function scenario(config: Scenario): Promise<void> {
  const env = { ...defaults, ...config.env };
  let recoveryCalls = 0;
  let reviewCalls = 0;
  let queries = 0;
  let ended = 0;
  const noop = () => {};
  const fakeConsole = { log: noop, warn: noop, error: noop };
  const fakePool = {
    async query(sql: string) {
      queries++;
      if (sql.includes("current_database")) return { rows: [{ database_name: config.db ?? "serviu_access_test" }] };
      if (sql.includes("SELECT p.id AS local_payment_id")) return { rows: config.candidates ?? [] };
      throw new Error(`SQL inesperado: ${sql.slice(0, 100)}`);
    },
    async end() { ended++; },
  };
  class FakePool {
    async query(sql: string) {
      if (!sql.includes("SELECT EXISTS")) throw new Error("Consulta externa inesperada");
      return { rows: [{ used: config.shared ?? false }] };
    }
    async end() {}
  }
  const fakeProcess = { env, argv: ["node", "worker.ts", "--once"] };
  await run(
    fakePool, FakePool,
    async () => {
      recoveryCalls++;
      if (config.webhookFails) throw new Error("Falha simulada na recuperacao de webhook");
      return { examined: 0, processed: 0, deferred: 0, errors: 0 };
    },
    async (paymentId: string) => {
      assert.ok(paymentId);
      reviewCalls++;
    },
    fakeProcess, fakeConsole,
  );
  assert.equal(reviewCalls, config.expectedRetries, `${config.name}: numero de retries`);
  assert.equal(recoveryCalls, config.expectedRecoveryCalls ?? 1, `${config.name}: recuperacao de webhook`);
  assert.equal(ended, 1, `${config.name}: encerra pool em --once`);
  console.log(`[OK] ${config.name}`);
}

await scenario({ name: "Retry desligado: nao altera acesso", env: { ASAAS_BILLING_ACCESS_RETRY_ENABLED: "false" }, expectedRetries: 0 });
await scenario({ name: "PAUSED + PAID: reavaliacao disparada", candidates: [{ local_payment_id: "local-1", billing_pause_state: "PAUSED" }], expectedRetries: 1 });
await scenario({ name: "RESUME_PENDING + PAID: reavaliacao disparada", candidates: [{ local_payment_id: "local-2", billing_pause_state: "RESUME_PENDING" }], expectedRetries: 1 });
await scenario({ name: "Nenhum pagamento elegivel: nenhuma reavaliacao", expectedRetries: 0 });
await scenario({ name: "Vinculo ambiguo: nao reativa", candidates: [{ local_payment_id: "a", billing_pause_state: "PAUSED" }, { local_payment_id: "b", billing_pause_state: "PAUSED" }], expectedRetries: 0 });
await scenario({ name: "Assinatura compartilhada com dev: recusa", shared: true, candidates: [{ local_payment_id: "a", billing_pause_state: "PAUSED" }], expectedRetries: 0 });
await scenario({ name: "Falha dos webhooks nao impede retry", webhookFails: true, candidates: [{ local_payment_id: "a", billing_pause_state: "PAUSED" }], expectedRetries: 1 });
await scenario({ name: "Flags de mutacao desligadas: sem retry", env: { ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED: "false" }, expectedRetries: 0 });
await scenario({ name: "Banco nao autorizado: sem retry", db: "postgres", candidates: [{ local_payment_id: "a", billing_pause_state: "PAUSED" }], expectedRetries: 0 });

console.log("TESTE DO RETRY APROVADO: 9 cenarios, somente simulacao, sem rede ou PostgreSQL.");
