import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  resolve(process.cwd(), "src/scripts/asaasBillingAccessWorker.ts"),
  "utf8",
);
const isolated = source.replace(
  /^import\s+(?:[\s\S]*?)\s+from\s+["'][^"']+["'];\s*/gm,
  "",
);
if (/^import\s/m.test(isolated)) throw new Error("Import nao isolado");
const compiled = ts.transpileModule(isolated, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  reportDiagnostics: true,
});
const errors = (compiled.diagnostics ?? []).filter(
  (d) => d.category === ts.DiagnosticCategory.Error,
);
if (errors.length) throw new Error("Falha na transpilacao isolada");
if (/^export\s/m.test(compiled.outputText)) throw new Error("Export nao isolado");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

type Scenario = {
  count: number;
  env?: Record<string, string>;
  argv?: string[];
  rejected?: string;
};
async function runScenario(config: Scenario) {
  const ids = Array.from({ length: config.count }, (_, i) =>
    `00000000-0000-0000-0000-${String(i + 1).padStart(12, "0")}`,
  );
  const env = {
    ASAAS_ENV: "sandbox",
    DB_NAME: "serviu_dev",
    DB_HOST: "localhost",
    ASAAS_BILLING_ACCESS_ENFORCEMENT: "false",
    ASAAS_BILLING_ACCESS_WORKER_ENABLED: "false",
    ...config.env,
  };
  const fakeProcess: {
    env: Record<string, string>;
    argv: string[];
    exitCode?: number;
  } = { env, argv: config.argv ?? ["node", "worker", "--once"] };
  const seen: string[] = [];
  let queries = 0;
  let ended = 0;
  let intervals = 0;
  let timerCallback: (() => void) | undefined;
  let timerMs: number | undefined;
  const fakePool = {
    async query(sql: string, params?: [string | null, number, string | null]) {
      queries++;
      if (sql.startsWith("SELECT current_database()")) {
        return { rows: [{ db: "serviu_dev", host: "::1", schema_name: "public" }] };
      }
      if (!params) throw new Error("Parametros ausentes");
      expect(sql).toContain("s.id = $3::uuid");
      const [after, limit, scope] = params;
      const rows = ids
        .filter((id) => (!after || id > after) && (!scope || id === scope))
        .slice(0, limit)
        .map((id) => ({ id, asaas_subscription_id: `sub_${id.replace(/-/g, "")}` }));
      return { rows };
    },
    async end() { ended++; },
  };
  const noop = () => {};
  const fakeConsole = { log: noop, error: noop };
  const run = new AsyncFunction(
    "pool", "enforceAsaasSubscriptionAccess", "process", "console", "setInterval",
    compiled.outputText,
  );
  const invocation = run(
    fakePool,
    async (subscriptionId: string) => {
      seen.push(subscriptionId);
      return {
        decision: "UNCHANGED",
        applied: false,
        reason: "simulacao",
        subscriptionChanged: false,
        restaurantChanged: false,
      };
    },
    fakeProcess,
    fakeConsole,
    (callback: () => void, ms: number) => { intervals++; timerCallback = callback; timerMs = ms; },
  );
  if (config.rejected) {
    await expect(invocation).rejects.toThrow(config.rejected);
  } else {
    await invocation;
  }
  if (timerCallback) {
    timerCallback();
    // Flush promise continuations of the mocked second tick.
    for (let i = 0; i < 30; i++) await Promise.resolve();
  }
  return { seen, queries, ended, intervals, timerMs, exitCode: fakeProcess.exitCode };
}

describe("Worker de acesso Asaas --once (sem rede/banco)", () => {
  it("percorre 13 assinaturas em dois lotes sem repetir", async () => {
    const result = await runScenario({ count: 13 });
    expect(result.seen).toHaveLength(13);
    expect(new Set(result.seen).size).toBe(13);
    expect(result.queries).toBe(2);
    expect(result.ended).toBe(1);
    expect(result.intervals).toBe(0);
    expect(result.exitCode).toBeUndefined();
  });
  it("nao repete ultimo lote quando o total e multiplo de 10", async () => {
    const result = await runScenario({ count: 20 });
    expect(result.seen).toHaveLength(20);
    expect(new Set(result.seen).size).toBe(20);
    expect(result.queries).toBe(3);
  });
  it("encerra pool mesmo com zero assinaturas", async () => {
    const result = await runScenario({ count: 0 });
    expect(result.seen).toHaveLength(0);
    expect(result.ended).toBe(1);
  });
  it("recusa aplicacao financeira no modo --once", async () => {
    const result = await runScenario({
      count: 1,
      env: { ASAAS_BILLING_ACCESS_ENFORCEMENT: "true" },
      rejected: "simulacao",
    });
    expect(result.seen).toHaveLength(0);
    expect(result.ended).toBe(1);
  });
  it("recusa ambiente de producao", async () => {
    const result = await runScenario({
      count: 1,
      env: { ASAAS_ENV: "production" },
      rejected: "Sandbox",
    });
    expect(result.seen).toHaveLength(0);
    expect(result.ended).toBe(1);
  });
  it("worker periodico Sandbox repete apenas o piloto a cada 5 minutos", async () => {
    const id = "00000000-0000-0000-0000-000000000002";
    const result = await runScenario({
      count: 3,
      argv: ["node", "worker", "--sandbox-pilot-subscription=" + id],
      env: { ASAAS_BILLING_ACCESS_WORKER_ENABLED: "true" },
    });
    expect(result.seen).toEqual(Array(2).fill("sub_" + id.replace(/-/g, "")));
    expect(result.intervals).toBe(1);
    expect(result.timerMs).toBe(5 * 60 * 1000);
  });
  it("recusa escopo de piloto em Production", async () => {
    const result = await runScenario({
      count: 3,
      argv: ["node", "worker", "--sandbox-pilot-subscription=00000000-0000-0000-0000-000000000002"],
      env: { ASAAS_ENV: "production", ASAAS_BILLING_ACCESS_WORKER_ENABLED: "true" },
      rejected: "Sandbox",
    });
    expect(result.seen).toEqual([]);
    expect(result.intervals).toBe(0);
  });
  it("recusa escopo vazio antes de selecionar qualquer conta", async () => {
    const result = await runScenario({
      count: 3, argv: ["node", "worker", "--sandbox-pilot-subscription="],
      env: { ASAAS_BILLING_ACCESS_WORKER_ENABLED: "true" }, rejected: "invalido",
    });
    expect(result.queries).toBe(0);
  });
  it("recusa banco remoto", async () => {
    const result = await runScenario({
      count: 1,
      env: { DB_HOST: "postgres.render.com" },
      rejected: "serviu_dev local",
    });
    expect(result.seen).toHaveLength(0);
    expect(result.ended).toBe(1);
  });
});
