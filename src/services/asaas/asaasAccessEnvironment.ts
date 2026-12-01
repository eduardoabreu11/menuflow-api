export type AsaasAccessEnv = {
  ASAAS_ENV?: string;
  ASAAS_BASE_URL?: string;
};

export function getAsaasAccessBaseUrl(
  env: AsaasAccessEnv = process.env,
): string {
  const expected =
    env.ASAAS_ENV === "sandbox"
      ? "https://api-sandbox.asaas.com/v3"
      : env.ASAAS_ENV === "production"
        ? "https://api.asaas.com/v3"
        : null;

  if (!expected) {
    throw new Error("Ambiente Asaas invalido");
  }

  const configured = env.ASAAS_BASE_URL;

  if (
    configured &&
    configured.replace(/\/+$/, "") !== expected
  ) {
    throw new Error(
      "ASAAS_BASE_URL incompatível com ASAAS_ENV"
    );
  }

  return expected;
}
