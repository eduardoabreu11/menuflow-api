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
  const fakePool = {
    async query(_sql: string, params: [string | null, number]) {
      queries++;
      const [after, limit] = params;
      const rows = ids
        .filter((id) => !after || id > after)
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
    () => { intervals++; },
  );
  if (config.rejected) {
    await expect(invocation).rejects.toThrow(config.rejected);
  } else {
    await invocation;
  }
  return { seen, queries, ended, intervals, exitCode: fakeProcess.exitCode };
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
