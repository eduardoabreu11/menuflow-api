import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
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
 * Tentativa antecipada e opcional em ambiente Asaas validado.
 * A rotina duravel de recuperacao continua sendo o fallback.
 * Nao confia no webhook para ativar: a conciliacao consulta o Asaas
 * e valida a sessao PAID, assinatura ACTIVE e vinculos no banco.
 */
export function scheduleAsaasCheckoutFastReconciliation(
  trigger: FastTrigger,
): boolean {
  if (
    process.env.ASAAS_CHECKOUT_FAST_RECONCILIATION_ENABLED !== "true" ||
    !trigger.checkoutId ||
    trigger.checkoutId.length > 150 ||
    (trigger.type === "PAYMENT_CREATED" &&
      !/^pay_[a-zA-Z0-9_]+$/.test(trigger.paymentId))
  ) {
    return false;
  }

  // Nunca iniciar consultas com ambiente ou URL incompatíveis.
  try {
    getAsaasAccessBaseUrl();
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
