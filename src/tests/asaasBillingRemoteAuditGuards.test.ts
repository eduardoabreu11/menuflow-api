import { describe, expect, it } from "vitest";
import {
  assertRemoteSandboxAuditAllowed,
  type BillingAuditEnv,
} from "../services/asaas/asaasBillingRemoteAuditGuards.js";

const good: BillingAuditEnv = {
  ASAAS_BILLING_REMOTE_AUDIT_ENABLED: "true",
  ASAAS_ENV: "sandbox",
  ASAAS_API_KEY: "test-only-key",
  ASAAS_BASE_URL: "https://api-sandbox.asaas.com/v3",
  ASAAS_BILLING_ACCESS_ENFORCEMENT: "false",
  DB_NAME: "serviu_ovi3",
  DB_HOST: "dpg-example.internal",
  DB_PORT: "5432",
  DB_USER: "audit",
  DB_PASSWORD: "fake",
};

function check(overrides: BillingAuditEnv = {}, args: string[] = []) {
  return () => assertRemoteSandboxAuditAllowed({ ...good, ...overrides }, args);
}

describe("Auditoria remota de acesso: fail-closed", () => {
  it("aceita somente Sandbox + banco remoto autorizado", () => {
    expect(check()).not.toThrow();
  });
  it("exige habilitacao explicita", () => {
    expect(check({ ASAAS_BILLING_REMOTE_AUDIT_ENABLED: "false" })).toThrow("desativada");
  });
  it("recusa producao Asaas", () => {
    expect(check({ ASAAS_ENV: "production" })).toThrow("Sandbox");
  });
  it("recusa endpoints Asaas fora do Sandbox", () => {
    expect(check({ ASAAS_BASE_URL: "https://api.asaas.com/v3" })).toThrow("Sandbox");
  });
  it("recusa banco diferente", () => {
    expect(check({ DB_NAME: "serviu_prod" })).toThrow("serviu_ovi3");
  });
  it("recusa PostgreSQL local", () => {
    expect(check({ DB_HOST: "localhost" })).toThrow("remoto");
    expect(check({ DB_HOST: "127.0.0.1" })).toThrow("remoto");
  });
  it("recusa enforcement ativo", () => {
    expect(check({ ASAAS_BILLING_ACCESS_ENFORCEMENT: "true" })).toThrow("enforcement");
  });
  it("recusa parametros extras, especialmente --apply", () => {
    expect(check({}, ["--apply"])).toThrow("--apply");
  });
  it("exige credenciais PostgreSQL", () => {
    expect(check({ DB_PASSWORD: undefined })).toThrow("Credenciais");
  });
});
