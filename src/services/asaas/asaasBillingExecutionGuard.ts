/**
 * Permissoes de escrita da orquestracao de inadimplencia.
 * Fail closed. Modos existentes de testes locais permanecem iguais.
 * Piloto remoto: exclusivamente Sandbox, um banco nomeado e UM ID.
 * Jamais habilita cobrancas/assinaturas de producao.
 */
const SUB_ID = /^sub_[A-Za-z0-9]+$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export function assertAsaasBillingSandboxWriteContext(
  actualDatabaseName: string | null | undefined,
  asaasSubscriptionId: string | null | undefined,
): void {
  if (process.env.ASAAS_ENV !== "sandbox" ||
      process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED !== "true") {
    throw new Error("Suspensao exige Asaas Sandbox e autorizacao explicita");
  }
  if (!asaasSubscriptionId || !SUB_ID.test(asaasSubscriptionId)) {
    throw new Error("Assinatura Asaas nao autorizada");
  }

  const local = LOCAL_HOSTS.has(process.env.DB_HOST ?? "");
  const allowedId = process.env.ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID;
  const databaseName = actualDatabaseName ?? "";

  // Ambiente clonado, exclusivamente LOCAL: preserva testes automatizados.
  if (local && databaseName === "serviu_access_test") return;

  // Modo antigo de teste local, limitado a uma assinatura.
  if (local && databaseName === "serviu_dev" &&
      process.env.ASAAS_BILLING_PAUSE_ALLOW_DEV_DB === "true" &&
      allowedId === asaasSubscriptionId) return;

  // Piloto no Render: proibido por padrao, Sandbox obrigatorio,
  // restrito ao nome exato do banco remoto e a UMA assinatura.
  if (!local &&
      process.env.ASAAS_BILLING_PAUSE_REMOTE_SANDBOX_ENABLED === "true" &&
      process.env.ASAAS_BILLING_PAUSE_REMOTE_DB_NAME &&
      process.env.DB_NAME &&
      process.env.ASAAS_BILLING_PAUSE_REMOTE_DB_NAME === databaseName &&
      process.env.DB_NAME === databaseName &&
      allowedId === asaasSubscriptionId) return;

  throw new Error("ABORTADO: escrita permitida somente em teste local ou piloto Sandbox remoto explicitamente autorizado");
}
