
import {
  recoverPendingAsaasWebhooks,
} from "../services/asaas/asaasWebhookRecoveryService.js";

const INTERVAL_MS = 5 * 60 * 1000;

let running = false;

async function runRecovery() {
  if (running) {
    return;
  }

  running = true;

  try {
    const result =
      await recoverPendingAsaasWebhooks();

    console.log(
      "[ASAAS RECOVERY] Resultado:",
      result,
    );
  } catch (error) {
    console.error(
      "[ASAAS RECOVERY] Erro geral:",
      error,
    );
  } finally {
    running = false;
  }
}

if (process.env.ASAAS_ENV !== "sandbox") {
  throw new Error(
    "Worker de recuperação permitido somente no Sandbox",
  );
}

console.log(
  "[ASAAS RECOVERY] Worker iniciado no Sandbox",
);

// Executa imediatamente ao iniciar.
await runRecovery();

// Depois verifica a cada cinco minutos.
setInterval(() => {
  void runRecovery();
}, INTERVAL_MS);
