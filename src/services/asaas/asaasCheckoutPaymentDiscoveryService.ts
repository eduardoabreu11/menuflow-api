import { asaasRequest } from "./asaasClient.js";

type AsaasPaymentPage = {
  data: unknown[];
  hasMore: boolean;
};

const PAGE_SIZE = 100;
const MAX_PAGES = 5;

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

/**
 * Localiza cobranças de um checkout no Asaas.
 *
 * Somente leitura.
 * Não cria pagamentos.
 * Não ativa assinaturas.
 * Não altera o PostgreSQL.
 */
export async function listAsaasCheckoutPaymentIds(
  checkoutId: string,
): Promise<string[]> {
  if (process.env.ASAAS_ENV !== "sandbox") {
    throw new Error(
      "Descoberta de pagamentos liberada apenas no Sandbox",
    );
  }

  if (!/^[A-Za-z0-9_-]{8,150}$/.test(checkoutId)) {
    throw new Error("ID do checkout invalido");
  }

  const paymentIds = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;

    const response = await asaasRequest<AsaasPaymentPage>(
      `/payments?checkoutSession=${encodeURIComponent(checkoutId)}&limit=${PAGE_SIZE}&offset=${offset}`,
      { method: "GET" },
    );

    if (
      !isRecord(response) ||
      !Array.isArray(response.data) ||
      typeof response.hasMore !== "boolean"
    ) {
      throw new Error("Resposta de listagem Asaas invalida");
    }

    for (const item of response.data) {
      if (!isRecord(item)) {
        throw new Error("Pagamento Asaas invalido");
      }

      if (
        item.checkoutSession != null &&
        item.checkoutSession !== checkoutId
      ) {
        throw new Error("Checkout divergente na listagem Asaas");
      }

      if (
        typeof item.id !== "string" ||
        !/^pay_[A-Za-z0-9_]+$/.test(item.id)
      ) {
        throw new Error("ID de pagamento Asaas invalido");
      }

      paymentIds.add(item.id);
    }

    if (!response.hasMore) {
      return [...paymentIds];
    }
  }

  throw new Error(
    "Limite de paginacao atingido; conciliacao manual necessaria",
  );
}