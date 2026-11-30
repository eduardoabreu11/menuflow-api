import { processBillingReceiptEmails } from "../services/billingReceiptEmailService.js";

const INTERVAL_MS = 60 * 1000;
let started = false;
let running = false;

async function runBillingEmails(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const result = await processBillingReceiptEmails();
    if (result.enqueued || result.sent || result.failed) {
      console.log("[SERVIU EMAIL] Resultado:", result);
    }
  } catch (error) {
    console.error("[SERVIU EMAIL] Falha na rotina:", error);
  } finally {
    running = false;
  }
}

export function startBillingReceiptEmails(): void {
  if (started) return;

  if (
    process.env.ASAAS_ENV !== "sandbox" ||
    process.env.BILLING_RECEIPT_EMAILS_ENABLED !== "true"
  ) {
    console.log("[SERVIU EMAIL] Confirmacoes financeiras desativadas.");
    return;
  }

  started = true;
  void runBillingEmails();
  const interval = setInterval(() => void runBillingEmails(), INTERVAL_MS);
  interval.unref();
  console.log("[SERVIU EMAIL] Confirmacoes financeiras ativadas.");
}
