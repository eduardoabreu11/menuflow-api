import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const files = [
  "src/scripts/asaasBillingAccessWorker.ts",
  "src/services/asaas/asaasSubscriptionAccessEnforcementService.ts",
];

for (const file of files) {
  describe(`Protecao Production: ${file}`, () => {
    const source = readFileSync(resolve(process.cwd(), file), "utf8");

    const match = source.match(
      /const asaasEnv = process\.env\.ASAAS_ENV;[\s\S]*?"Aplicacao financeira em Production ainda nao autorizada",\s*\);\s*\}/
    );

    if (!match) {
      throw new Error(`Protecao nao encontrada: ${file}`);
    }

    // Executa somente o trecho de validacao.
    // Nenhum import, banco, rede ou worker e iniciado.
    const check = new Function("process", match[0]);

    function run(env: string, enabled: string) {
      return () => check({
        env: {
          ASAAS_ENV: env,
          ASAAS_BILLING_ACCESS_ENFORCEMENT: enabled,
        },
      });
    }

    it("recusa Production com enforcement ativo", () => {
      expect(run("production", "true"))
        .toThrow("Production ainda nao autorizada");
    });

    it("permite passar pela protecao em simulacao", () => {
      expect(run("production", "false")).not.toThrow();
    });

    it("preserva Sandbox", () => {
      expect(run("sandbox", "true")).not.toThrow();
    });

    it("recusa ambiente invalido", () => {
      expect(run("invalid", "false"))
        .toThrow("Ambiente Asaas invalido");
    });
  });
}
