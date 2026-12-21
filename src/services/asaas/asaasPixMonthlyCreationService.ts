import { assertProductionPixDatabase } from "./asaasPixProductionPilotProof.js";
import { pixMutationAllowed } from "./asaasPixProductionPilotPolicy.js";
import { pool } from "../../database/database.js";
import { AppError } from "../../utils/AppError.js";
import {
  createAsaasPixMonthlyCharge,
  type PixMonthlyCharge,
} from "./asaasPixMonthlyGatewayService.js";
import { reservePixMonthlyPayment } from "./asaasPixMonthlyReservationService.js";

/**
 * Orquestrador PIX mensal V1 (somente Sandbox).
 * Nunca repetir POST ao Asaas depois que o estágio REQUESTED foi gravado.
 * REQUESTED sem gateway_payment_id exige conciliação pelo externalReference.
 * Não concede acesso, não marca como PAID e não cria cliente Asaas.
 */

type StartPixInput = {
  ownerUserId: string; // obtido EXCLUSIVAMENTE do JWT validado, nunca do body
  subscriptionId: string;
  dueDate: string;
};

type PixCreationResult = {
  localPaymentId: string;
  asaasPaymentId: string;
  invoiceUrl: string | null;
  status: "PENDING";
};

type LockedRow = {
  id: string;
  owner_user_id: string;
  subscription_id: string;
  amount: string;
  due_date: string;
  status: string;
  gateway_provider: string;
  gateway_payment_id: string | null;
  gateway_response: { origin?: string; stage?: string } | null;
};

const ORIGIN = "SERVIU_PIX_MONTHLY_V1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOMER = /^cus_[a-zA-Z0-9_]+$/;

function assertCreationScope(owner: string): void {
  if (
    !pixMutationAllowed(owner) ||
    process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED !== "true"
  ) {
    throw new AppError("PIX mensal não habilitado no Sandbox", 403);
  }
}

function cents(value: string | number): number {
  const raw = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw new AppError("Valor mensal inválido", 409);
  }
  const [whole, fraction = ""] = raw.split(".");
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new AppError("Valor mensal inválido", 409);
  }
  return result;
}

/**
 * Um cliente Asaas precisa estar previamente cadastrado e associado ao owner.
 * O onboarding de cliente PIX ainda NÃO está implementado neste módulo.
 */
async function getExistingOwnerCustomer(ownerUserId: string): Promise<string> {
  const result = await pool.query<{ asaas_customer_id: string | null }>(
    `SELECT asaas_customer_id
       FROM users
      WHERE id = $1 AND role = 'RESTAURANT_OWNER'`,
    [ownerUserId],
  );
  const id = result.rows[0]?.asaas_customer_id;
  if (!id || !CUSTOMER.test(id)) {
    throw new AppError(
      "Proprietário sem cliente Asaas verificado; cadastrar cliente antes de gerar PIX",
      409,
    );
  }
  return id;
}

/**
 * CLAIM atômico, antes de qualquer chamada remota.
 * A transação com lock impede duas requisições de dispararem POST concorrente.
 */
async function claimReservedPayment(
  paymentId: string,
  input: StartPixInput,
): Promise<{ amount: number; dueDate: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<LockedRow>(
      `SELECT id, owner_user_id, subscription_id, amount::text,
              due_date::text, status, gateway_provider,
              gateway_payment_id, gateway_response
         FROM payments
        WHERE id = $1 AND owner_user_id = $2 AND subscription_id = $3
        FOR UPDATE`,
      [paymentId, input.ownerUserId, input.subscriptionId],
    );
    const p = result.rows[0];
    if (!p || p.gateway_provider !== "ASAAS" || p.status !== "PENDING" ||
        p.due_date !== input.dueDate || p.gateway_payment_id !== null ||
        p.gateway_response?.origin !== ORIGIN ||
        p.gateway_response?.stage !== "RESERVED") {
      throw new AppError(
        "PIX já solicitado ou reserva inconsistente; conciliar antes de tentar novamente",
        409,
      );
    }
    const amount = cents(p.amount) / 100;
    await client.query(
      `UPDATE payments
          SET gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $2::jsonb, gateway_updated_at = NOW()
        WHERE id = $1`,
      [p.id, JSON.stringify({ origin: ORIGIN, stage: "REQUESTED", requestedAt: new Date().toISOString() })],
    );
    await client.query("COMMIT");
    return { amount, dueDate: p.due_date };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Vincula exclusivamente a cobrança que acabou de ser retornada.
 * Se o DB falhar, o registro fica REQUESTED para recuperação manual.
 */
async function persistAsaasPixPayment(
  localPaymentId: string,
  input: StartPixInput,
  customerId: string,
  amount: number,
  charge: PixMonthlyCharge,
): Promise<PixCreationResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<LockedRow>(
      `SELECT id, owner_user_id, subscription_id, amount::text,
              due_date::text, status, gateway_provider,
              gateway_payment_id, gateway_response
         FROM payments
        WHERE id = $1 AND owner_user_id = $2 AND subscription_id = $3
        FOR UPDATE`,
      [localPaymentId, input.ownerUserId, input.subscriptionId],
    );
    const p = result.rows[0];
    if (!p || p.status !== "PENDING" || p.gateway_provider !== "ASAAS" ||
        p.gateway_payment_id !== null || p.gateway_response?.origin !== ORIGIN ||
        p.gateway_response?.stage !== "REQUESTED" ||
        p.due_date !== input.dueDate || cents(p.amount) !== cents(amount) ||
        charge.customer !== customerId || charge.externalReference !== p.id ||
        charge.billingType !== "PIX" || charge.dueDate !== p.due_date ||
        cents(charge.value) !== cents(amount)) {
      throw new AppError("Cobrança PIX divergente; conciliação necessária", 409);
    }
    const updated = await client.query<{ id: string }>(
      `UPDATE payments SET
         gateway_payment_id = $2,
         gateway_invoice_url = $3,
         gateway_status = $4,
         gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $5::jsonb,
         gateway_created_at = NOW(),
         gateway_updated_at = NOW(),
         updated_at = NOW()
       WHERE id = $1 AND gateway_payment_id IS NULL
       RETURNING id`,
      [
        p.id,
        charge.id,
        charge.invoiceUrl ?? null,
        charge.status,
        JSON.stringify({
          origin: ORIGIN,
          stage: "LINKED",
          asaasPaymentId: charge.id,
          customerId,
          billingType: charge.billingType,
          dueDate: charge.dueDate,
          value: charge.value,
          gatewayStatus: charge.status,
        }),
      ],
    );
    if (updated.rowCount !== 1) {
      throw new AppError("Falha ao vincular cobrança PIX; conciliação necessária", 409);
    }
    await client.query("COMMIT");
    return {
      localPaymentId: p.id,
      asaasPaymentId: charge.id,
      invoiceUrl: charge.invoiceUrl ?? null,
      status: "PENDING",
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Ponto de entrada para futura rota autenticada; NÃO expor ainda.
 * Falhas depois do claim são intencionalmente não repetíveis por esta função.
 */
export async function createReservedAsaasPixMonthlyPayment(
  input: StartPixInput,
): Promise<PixCreationResult> {
  assertCreationScope(input.ownerUserId);
  await assertProductionPixDatabase(input.ownerUserId);
  if (!UUID.test(input.ownerUserId) || !UUID.test(input.subscriptionId)) {
    throw new AppError("Proprietário ou assinatura inválidos", 400);
  }

  // Garantir cadastro do cliente ANTES de reservar competência.
  const customerId = await getExistingOwnerCustomer(input.ownerUserId);
  const reservation = await reservePixMonthlyPayment(input);
  if (reservation.gatewayPaymentId || reservation.status !== "PENDING") {
    throw new AppError("Mensalidade já vinculada; utilize consulta de pagamento", 409);
  }

  // O claim só passa uma vez, inclusive para reservas reutilizadas.
  const claimed = await claimReservedPayment(reservation.id, input);

  // Não efetuar retry do POST após qualquer erro; reconciliar externalReference.
  const charge = await createAsaasPixMonthlyCharge({
    asaasCustomerId: customerId,
    localPaymentId: reservation.id,
    amount: claimed.amount,
    dueDate: claimed.dueDate,
    description: "Mensalidade Serviu via PIX",
  });
  return persistAsaasPixPayment(reservation.id, input, customerId, claimed.amount, charge);
}
