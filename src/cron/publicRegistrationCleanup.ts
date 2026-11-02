
import {
  deleteExpiredPublicRegistrations,
} from "../repositories/userRepository.js";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

let isRunning = false;

async function runPublicRegistrationCleanup() {
  if (isRunning) {
    return;
  }

  isRunning = true;

  try {
    const deletedCount =
      await deleteExpiredPublicRegistrations();

    if (deletedCount > 0) {
      console.log(
        `🧹 Serviu: ${deletedCount} cadastro(s) público(s) expirado(s) removido(s).`,
      );
    }
  } catch (error) {
    console.error(
      "❌ Erro na limpeza de cadastros públicos:",
      error,
    );
  } finally {
    isRunning = false;
  }
}

export function startPublicRegistrationCleanup() {
  // Executa uma limpeza ao iniciar a API.
  void runPublicRegistrationCleanup();

  // Depois verifica novamente a cada hora.
  const interval = setInterval(() => {
    void runPublicRegistrationCleanup();
  }, CLEANUP_INTERVAL_MS);

  interval.unref();

  console.log(
    "🧹 Limpeza de cadastros públicos ativada.",
  );
}
