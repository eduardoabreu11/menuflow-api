/**
 * Endereco do Asaas para os modulos de suspensao.
 * O endereco nao e segredo: a validacao estrita impede enviar o token
 * para hosts inesperados por erro de configuracao.
 *
 * Esta funcao nao habilita execucao em producao: os guards de
 * preview/transicao/limpeza continuam restringindo ao Sandbox.
 */
const ALLOWED = {
  sandbox: "https://api-sandbox.asaas.com/v3",
  production: "https://api.asaas.com/v3",
} as const;

export function getAsaasBillingBaseUrl(): string {
  const environment = process.env.ASAAS_ENV;
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error("ASAAS_ENV deve ser sandbox ou production");
  }
  const expected = ALLOWED[environment];
  const configured = process.env.ASAAS_BASE_URL?.trim();

  // Compatibilidade com testes locais antigos; em producao e obrigatorio
  // declarar explicitamente o endereco correto.
  if (!configured && environment === "sandbox") return expected;
  if (!configured) throw new Error("ASAAS_BASE_URL obrigatoria em producao");

  const normalized = configured.replace(/\/+$/, "");
  if (normalized !== expected) {
    throw new Error("ASAAS_BASE_URL nao corresponde ao ASAAS_ENV; acesso ao gateway recusado");
  }
  return expected;
}
