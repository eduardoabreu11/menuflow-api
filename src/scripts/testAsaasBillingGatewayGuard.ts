import { strict as assert } from "node:assert";
import { getAsaasBillingBaseUrl } from "../services/asaas/asaasBillingGatewayConfig.js";
import { assertAsaasBillingSandboxWriteContext } from "../services/asaas/asaasBillingExecutionGuard.js";

const original = { ...process.env };
try {
  process.env.ASAAS_ENV = "sandbox";
  process.env.ASAAS_BASE_URL = "https://api-sandbox.asaas.com/v3";
  assert.equal(getAsaasBillingBaseUrl(), "https://api-sandbox.asaas.com/v3");
  process.env.ASAAS_BASE_URL = "https://dominio-invalido.com/v3";
  assert.throws(() => getAsaasBillingBaseUrl());
  process.env.ASAAS_BASE_URL = "https://api-sandbox.asaas.com/v3";
  process.env.ASAAS_ENV = "production";
  assert.throws(() => getAsaasBillingBaseUrl());
  process.env.ASAAS_ENV = "sandbox";
  process.env.ASAAS_BILLING_PAUSE_MUTATIONS_ENABLED = "true";
  process.env.DB_HOST = "localhost";
  process.env.ASAAS_BILLING_PAUSE_ALLOW_DEV_DB = "true";
  process.env.ASAAS_BILLING_PAUSE_ALLOWED_SUBSCRIPTION_ID = "sub_abc123";
  assert.doesNotThrow(() => assertAsaasBillingSandboxWriteContext("serviu_dev", "sub_abc123"));
  assert.throws(() => assertAsaasBillingSandboxWriteContext("serviu_dev", "sub_outro"));
  process.env.DB_HOST = "database.render.internal";
  delete process.env.ASAAS_BILLING_PAUSE_REMOTE_SANDBOX_ENABLED;
  process.env.DB_NAME = "serviu_sandbox_test";
  process.env.ASAAS_BILLING_PAUSE_REMOTE_DB_NAME = "serviu_sandbox_test";
  assert.throws(() => assertAsaasBillingSandboxWriteContext("serviu_sandbox_test", "sub_abc123"));
  process.env.ASAAS_BILLING_PAUSE_REMOTE_SANDBOX_ENABLED = "true";
  assert.doesNotThrow(() => assertAsaasBillingSandboxWriteContext("serviu_sandbox_test", "sub_abc123"));
  assert.throws(() => assertAsaasBillingSandboxWriteContext("serviu_outro", "sub_abc123"));
  assert.throws(() => assertAsaasBillingSandboxWriteContext("serviu_sandbox_test", "sub_outro"));
  process.env.ASAAS_ENV = "production";
  assert.throws(() => assertAsaasBillingSandboxWriteContext("serviu_sandbox_test", "sub_abc123"));
  console.log("TESTE CONFIGURACAO ASAAS: APROVADO (sem banco/rede)");
} finally {
  process.env = original;
}
