import { assertProductionPixBinding } from "./asaasPixProductionPilotProof.js";
import { pixGatewayMatches } from "./asaasPixProductionPilotPolicy.js";
import { asaasRequest } from "./asaasClient.js";
import { ensureAsaasConfigured } from "../../config/asaas.js";
import { AppError } from "../../utils/AppError.js";

/**
 * Adaptador isolado do Asaas para cobranças PIX mensais avulsas.
 * NÃO cria registros locais, NÃO concede acesso e NÃO implementa retry.
 * O chamador deve reservar uma competência única no PostgreSQL ANTES do POST,
 * persistir o ID retornado e conciliar tentativas de resultado incerto.
 */

export type PixMonthlyChargeInput = {
  /** ID de cliente Asaas previamente validado como pertencente ao dono. */
  asaasCustomerId: string;
  /** ID UUID de uma reserva local já persistida, usado como referência externa. */
  localPaymentId: string;
  /** Valor do plano em reais; deve coincidir com o valor da assinatura local. */
  amount: number;
  /** Data YYYY-MM-DD previamente definida pela regra da competência mensal. */
  dueDate: string;
  description: string;
};

export type PixMonthlyCharge = {
  id: string;
  customer: string;
  billingType: string;
  value: number;
  dueDate: string;
  status: string;
  externalReference?: string | null;
  invoiceUrl?: string | null;
};

export type PixQrCode = {
  encodedImage: string;
  payload: string;
  expirationDate: string | null;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYMENT_ID_PATTERN = /^pay_[a-zA-Z0-9_]+$/;
const CUSTOMER_ID_PATTERN = /^cus_[a-zA-Z0-9_]+$/;

function assertDate(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError("Vencimento PIX inválido", 400);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw new AppError("Vencimento PIX inválido", 400);
  }
}

function sameMoney(a: number, b: number): boolean {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100);
}

/**
 * Cria cobrança externa APENAS durante homologação em Sandbox.
 * Atenção: externalReference NÃO garante idempotência de POST no Asaas.
 * Não chame novamente após timeout, 5xx ou resposta ambígua sem conciliação.
 */
export async function createAsaasPixMonthlyCharge(
  input: PixMonthlyChargeInput,
): Promise<PixMonthlyCharge> {
  const config = ensureAsaasConfigured();
  if (!pixGatewayMatches(config)) {
    throw new AppError("Criação de PIX mensal restrita ao Sandbox", 403);
  }
  if (process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED !== "true") {
    throw new AppError("Criação de PIX mensal não habilitada", 503);
  }
  if (!CUSTOMER_ID_PATTERN.test(input.asaasCustomerId)) {
    throw new AppError("Cliente Asaas inválido", 400);
  }
  if (!UUID_PATTERN.test(input.localPaymentId)) {
    throw new AppError("Reserva local de pagamento inválida", 400);
  }
  if (!Number.isFinite(input.amount) || input.amount <= 0 ||
      !Number.isSafeInteger(Math.round(input.amount * 100)) ||
      Math.abs(input.amount * 100 - Math.round(input.amount * 100)) > 0.000001) {
    throw new AppError("Valor PIX inválido", 400);
  }
  assertDate(input.dueDate);
  if (!input.description.trim() || input.description.length > 500) {
    throw new AppError("Descrição PIX inválida", 400);
  }

  await assertProductionPixBinding({localId:input.localPaymentId,customer:input.asaasCustomerId,amount:input.amount,due:input.dueDate,mode:'create'});
  const charge = await asaasRequest<PixMonthlyCharge>("/payments", {
    method: "POST",
    body: {
      customer: input.asaasCustomerId,
      billingType: "PIX",
      value: input.amount,
      dueDate: input.dueDate,
      description: input.description.trim(),
      externalReference: input.localPaymentId,
    },
  });

  if (!charge || !PAYMENT_ID_PATTERN.test(charge.id) ||
      charge.customer !== input.asaasCustomerId ||
      charge.billingType !== "PIX" ||
      charge.externalReference !== input.localPaymentId ||
      charge.dueDate !== input.dueDate ||
      !sameMoney(charge.value, input.amount)) {
    // O Asaas pode ter criado a cobrança: exigir conciliação, não repetir o POST.
    throw new AppError(
      "Resposta PIX divergente; conciliar no Asaas antes de nova tentativa",
      502,
    );
  }
  return charge;
}

/** Apenas consulta QR de cobrança já identificada; não cria nova cobrança. */
export async function getAsaasPixQrCode(paymentId: string): Promise<PixQrCode> {
  if (!PAYMENT_ID_PATTERN.test(paymentId)) {
    throw new AppError("Identificador de cobrança Asaas inválido", 400);
  }
  await assertProductionPixBinding({remoteId:paymentId,mode:"linked"});
  const result = await asaasRequest<Partial<PixQrCode>>(
    `/payments/${encodeURIComponent(paymentId)}/pixQrCode`,
  );
  if (!result || typeof result.encodedImage !== "string" ||
      !result.encodedImage || typeof result.payload !== "string" ||
      !result.payload) {
    throw new AppError("QR Code PIX indisponível; conciliação necessária", 502);
  }
  return {
    encodedImage: result.encodedImage,
    payload: result.payload,
    expirationDate: typeof result.expirationDate === "string"
      ? result.expirationDate : null,
  };
}
