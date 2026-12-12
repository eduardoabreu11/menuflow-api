import { getAsaasAccessBaseUrl } from "../services/asaas/asaasAccessEnvironment.js";
import { pool } from "../database/database.js";

import {
  recoverPendingAsaasCheckoutWebhooks,
} from "../services/asaas/asaasCheckoutWebhookInboxRecoveryService.js";

import {
  recoverPendingAsaasWebhooks,
} from "../services/asaas/asaasWebhookRecoveryService.js";

import {
  recoverPaidAsaasCheckouts,
} from "../services/asaas/asaasPaidCheckoutRecoveryService.js";

import { recoverExpiredAsaasCheckouts } from "../services/asaas/asaasExpiredCheckoutRecoveryService.js";

const INTERVAL_MS = 5 * 60 * 1000;

const LOCK_KEY_1 = 736118;
const LOCK_KEY_2 = 20261128;

let running = false;
let started = false;

async function runRecovery(): Promise<void> {
  if (running) return;

  running = true;

  let client: import("pg").PoolClient | null = null;
  let locked = false;

  try {
    client = await pool.connect();

    const lockResult = await client.query<{
      acquired: boolean;
    }>(
      `SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired`,
      [LOCK_KEY_1, LOCK_KEY_2],
    );

    locked = lockResult.rows[0]?.acquired === true;

    if (!locked) {
      return;
    }

    // Reprocessar checkouts autenticados e persistidos antes
    // dos pagamentos: pode recuperar um CREATING sem ID Asaas.
    try {
      const result = await recoverPendingAsaasCheckoutWebhooks();

      if (result.examined > 0 || result.errors > 0) {
        console.log("[ASAAS CHECKOUT INBOX] Resultado:", result);
      }
    } catch (error) {
      console.error("[ASAAS CHECKOUT INBOX] Falha:", error);
    }

    // Liberar somente checkouts com prova autenticada de expiracao;
    // hora local, sozinha, nunca libera segunda cobranca.
    try {
      const result = await recoverExpiredAsaasCheckouts();
      if (result.examined > 0 || result.errors > 0) {
        console.log("[ASAAS EXPIRED RECOVERY] Resultado:", result);
      }
    } catch (error) {
      console.error("[ASAAS EXPIRED RECOVERY] Falha:", error);
    }
    // Recuperar eventos financeiros registrados.
    try {
      const result = await recoverPendingAsaasWebhooks();

      if (result.examined > 0 || result.errors > 0) {
        console.log("[ASAAS RECOVERY] Resultado:", result);
      }
    } catch (error) {
      console.error("[ASAAS RECOVERY] Falha nos pagamentos:", error);
    }

    // Recuperar checkouts pagos sem conciliacao completa.
    try {
      const result = await recoverPaidAsaasCheckouts();

      if (result.examined > 0 || result.errors > 0) {
        console.log("[ASAAS CHECKOUT RECOVERY] Resultado:", result);
      }
    } catch (error) {
      console.error("[ASAAS CHECKOUT RECOVERY] Falha:", error);
    }
  } catch (error) {
    console.error(
      "[ASAAS RECOVERY] Erro na recuperacao:",
      error,
    );
  } finally {
    try {
      if (client) {
        let discardConnection = false;

        if (locked) {
          try {
            const unlock = await client.query<{ unlocked: boolean }>(
              `SELECT pg_advisory_unlock($1::int, $2::int) AS unlocked`,
              [LOCK_KEY_1, LOCK_KEY_2],
            );

            if (unlock.rows[0]?.unlocked !== true) {
              discardConnection = true;
              console.error("[ASAAS RECOVERY] Lock nao liberado.");
            }
          } catch (unlockError) {
            discardConnection = true;
            console.error(
              "[ASAAS RECOVERY] Falha ao liberar lock:",
              unlockError,
            );
          }
        }

        client.release(discardConnection);
      }
    } finally {
      running = false;
    }
  }
}

export function startAsaasWebhookRecovery(): void {
  if (started) return;

  if (
    process.env.ASAAS_WEBHOOK_RECOVERY_ENABLED !== "true"
  ) {
    console.log(
      "[ASAAS RECOVERY] Recuperacao automatica desativada.",
    );
    return;
  }

  getAsaasAccessBaseUrl();
  started = true;

  void runRecovery();

  const interval = setInterval(() => {
    void runRecovery();
  }, INTERVAL_MS);

  interval.unref();

  console.log(
    "[ASAAS RECOVERY] Recuperacao automatica ativada.",
  );
}