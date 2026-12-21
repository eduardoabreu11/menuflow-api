import { assertProductionPixBinding } from "./asaasPixProductionPilotProof.js";
import { pixGatewayMatches } from "./asaasPixProductionPilotPolicy.js";
import { asaasRequest } from "./asaasClient.js";
import { ensureAsaasConfigured } from "../../config/asaas.js";
import { AppError } from "../../utils/AppError.js";

/** Discovery read-only for a *single* local PIX reservation. No database writes. */
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOMER = /^cus_[A-Za-z0-9_]+$/;
const PAYMENT = /^pay_[A-Za-z0-9_]+$/;

type Page = { data: unknown[]; hasMore: boolean };

export type PixDiscoveredPayment = {
  id: string;
  customer: string;
  billingType: "PIX";
  value: number;
  dueDate: string;
  status: string;
  externalReference: string;
  invoiceUrl: string | null;
  subscription: null;
  checkoutSession: null;
};

export type PixDiscoveryResult =
  | { decision: "NONE"; payment: null }
  | { decision: "ONE"; payment: PixDiscoveredPayment }
  | { decision: "REVIEW"; payment: null; reason: string };

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * Lists a payment by Asaas externalReference; this key is a filter, NOT an
 * idempotency guarantee. NONE never means it is safe to repeat POST.
 */
export async function discoverAsaasPixMonthlyPayment(input: {
  localPaymentId: string;
  asaasCustomerId: string;
  amount: number;
  dueDate: string;
}): Promise<PixDiscoveryResult> {
  const config = ensureAsaasConfigured();
  if (!pixGatewayMatches(config)) {
    throw new AppError("Conciliacao PIX nesta etapa somente no Sandbox", 403);
  }
  if (!UUID.test(input.localPaymentId) || !CUSTOMER.test(input.asaasCustomerId) ||
      !validDate(input.dueDate) || !Number.isFinite(input.amount) || input.amount <= 0 ||
      Math.abs(input.amount * 100 - Math.round(input.amount * 100)) > 0.000001) {
    throw new AppError("Parametros de conciliacao PIX invalidos", 400);
  }

  await assertProductionPixBinding({localId:input.localPaymentId,customer:input.asaasCustomerId,amount:input.amount,due:input.dueDate,mode:"discover"});
  let found: PixDiscoveredPayment | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const path = `/payments?externalReference=${encodeURIComponent(input.localPaymentId)}&limit=${PAGE_SIZE}&offset=${offset}`;
    const response = await asaasRequest<Page>(path, { method: "GET" });
    if (!record(response) || !Array.isArray(response.data) ||
        typeof response.hasMore !== "boolean" || response.data.length > PAGE_SIZE) {
      return { decision: "REVIEW", payment: null, reason: "Resposta de listagem invalida" };
    }
    for (const raw of response.data) {
      if (!record(raw) || typeof raw.id !== "string" || !PAYMENT.test(raw.id) ||
          raw.externalReference !== input.localPaymentId) {
        return { decision: "REVIEW", payment: null, reason: "Resultado Asaas inconsistente" };
      }
      // Even a divergent result must prevent automatic re-creation or linking.
      if (raw.customer !== input.asaasCustomerId || raw.billingType !== "PIX" ||
          raw.dueDate !== input.dueDate ||
          typeof raw.value !== "number" || !Number.isFinite(raw.value) ||
          Math.round(raw.value * 100) !== Math.round(input.amount * 100) ||
          raw.subscription != null || raw.checkoutSession != null ||
          typeof raw.status !== "string" || !raw.status) {
        return { decision: "REVIEW", payment: null, reason: "Cobranca Asaas divergente" };
      }
      if (found) {
        return { decision: "REVIEW", payment: null, reason: "Mais de uma cobranca para a referencia" };
      }
      found = {
        id: raw.id,
        customer: raw.customer as string,
        billingType: "PIX",
        dueDate: raw.dueDate as string,
        value: raw.value,
        status: raw.status,
        externalReference: input.localPaymentId,
        invoiceUrl: typeof raw.invoiceUrl === "string" ? raw.invoiceUrl : null,
        subscription: null,
        checkoutSession: null,
      };
    }
    if (!response.hasMore) return found
      ? { decision: "ONE", payment: found }
      : { decision: "NONE", payment: null };
  }
  return { decision: "REVIEW", payment: null, reason: "Limite de paginacao atingido" };
}
