/**
 * Validacao pura: jamais importa pool, acessa rede ou modifica dados.
 * Uso exclusivo: auditoria remota (somente leitura) no Asaas Sandbox.
 */
export type BillingAuditEnv = Record<string, string | undefined>;

export function assertRemoteSandboxAuditAllowed(
  env: BillingAuditEnv,
  args: string[],
): void {
  if (args.length !== 0) {
    throw new Error("Auditoria remota nao aceita argumentos ou --apply");
  }
  if (env.ASAAS_BILLING_REMOTE_AUDIT_ENABLED !== "true") {
    throw new Error("Auditoria remota desativada");
  }
  if (env.ASAAS_ENV !== "sandbox") {
    throw new Error("Auditoria remota permitida somente no Asaas Sandbox");
  }
  if (env.ASAAS_BILLING_ACCESS_ENFORCEMENT === "true") {
    throw new Error("Desative enforcement antes da auditoria remota");
  }
  if (!env.ASAAS_API_KEY) {
    throw new Error("ASAAS_API_KEY nao configurada");
  }
  if (env.ASAAS_BASE_URL) {
    let origin: string;
    try {
      origin = new URL(env.ASAAS_BASE_URL).origin;
    } catch {
      throw new Error("ASAAS_BASE_URL invalida");
    }
    if (origin !== "https://api-sandbox.asaas.com") {
      throw new Error("ASAAS_BASE_URL deve apontar para Sandbox");
    }
  }
  if (env.DB_NAME !== "serviu_ovi3") {
    throw new Error("Auditoria remota exige o banco Sandbox serviu_ovi3");
  }
  const host = (env.DB_HOST ?? "").trim().toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  ) {
    throw new Error("Auditoria remota exige host PostgreSQL remoto");
  }
  if (!env.DB_USER || !env.DB_PASSWORD || !env.DB_PORT) {
    throw new Error("Credenciais de conexao PostgreSQL incompletas");
  }
}
