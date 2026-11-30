import {
  reconcileAsaasPaymentById,
  reconcileStoredAsaasPayments,
} from "./asaasCheckoutReconciliationService.js";

type FastTrigger =
  | { type: "CHECKOUT_PAID"; checkoutId: string }
  | {
      type: "PAYMENT_CREATED";
      checkoutId: string;
      paymentId: string;
    };

/**
 * Tentativa antecipada e opcional, exclusiva do Sandbox.
 * A rotina duravel de recuperacao continua sendo o fallback.
 * Nao confia no webhook para ativar: a conciliacao consulta o Asaas
 * e valida a sessao PAID, assinatura ACTIVE e vinculos no banco.
 */
export function scheduleAsaasCheckoutFastReconciliation(
  trigger: FastTrigger,
): boolean {
  if (
    process.env.ASAAS_ENV !== "sandbox" ||
    process.env.ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED !== "true" ||
    !trigger.checkoutId ||
    trigger.checkoutId.length > 150 ||
    (trigger.type === "PAYMENT_CREATED" &&
      !/^pay_[a-zA-Z0-9_]+$/.test(trigger.paymentId))
  ) {
    return false;
  }

  // A flag Sandbox sozinha nao basta se uma URL customizada
  // apontar acidentalmente para o Asaas de producao.
  try {
    const baseUrl =
      process.env.ASAAS_BASE_URL ?? "https://api-sandbox.asaas.com/v3";
    if (new URL(baseUrl).origin !== "https://api-sandbox.asaas.com") {
      return false;
    }
  } catch {
    return false;
  }

  // O evento ja foi persistido; responder ao Asaas nao deve
  // depender da latencia da API de pagamentos.
  void Promise.resolve()
    .then(async () => {
      if (trigger.type === "CHECKOUT_PAID") {
        await reconcileStoredAsaasPayments(trigger.checkoutId);
        return;
      }

      const result = await reconcileAsaasPaymentById(trigger.paymentId);
      if (result.linked) {
        console.log(
          "[ASAAS CHECKOUT FAST] Pagamento vinculado:",
          trigger.paymentId,
        );
      }
    })
    .catch((error: unknown) => {
      console.error(
        "[ASAAS CHECKOUT FAST] Tentativa antecipada falhou; recuperacao periodica preservada:",
        trigger.type,
        trigger.checkoutId,
        error,
      );
    });

  return true;
}
