import dotenv from "dotenv";

dotenv.config();

// Impede que este script acesse o banco principal por engano.
// A configuração precisa ser aplicada ANTES da importação do pool.
const allowedHosts = new Set(["localhost", "127.0.0.1", "::1"]);
if (!allowedHosts.has(process.env.DB_HOST ?? "")) {
  throw new Error("Este teste exige DB_HOST local (localhost/127.0.0.1)");
}
if (process.env.ASAAS_ENV !== "sandbox") {
  throw new Error("Este teste exige ASAAS_ENV=sandbox");
}
process.env.DB_NAME = "serviu_access_test";
process.env.ASAAS_BILLING_ACCESS_ENFORCEMENT = "false";
process.env.ASAAS_BILLING_ACCESS_WORKER_ENABLED = "false";

const subscriptionId = process.argv[2];
if (!subscriptionId) {
  throw new Error("Uso: npx tsx src/scripts/previewAsaasBillingPause.ts sub_XXXXXXXX");
}

const { pool } = await import("../database/database.js");
try {
  const result = await pool.query<{ db: string }>(
    "SELECT current_database() AS db",
  );
  if (result.rows[0]?.db !== "serviu_access_test") {
    throw new Error("Banco incorreto: cancelado sem executar prévia");
  }

  const { previewAsaasBillingPause } = await import(
    "../services/asaas/asaasBillingPausePreviewService.js"
  );
  const preview = await previewAsaasBillingPause(subscriptionId);
  console.log("[SERVIU] Banco: serviu_access_test");
  console.log("[SERVIU] Operação: SOMENTE LEITURA (nenhuma atualização)");
  console.log(JSON.stringify(preview, null, 2));
} finally {
  await pool.end();
}
