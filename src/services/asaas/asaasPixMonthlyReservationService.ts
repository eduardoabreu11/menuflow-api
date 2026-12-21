import { assertProductionPixDatabase } from "./asaasPixProductionPilotProof.js";
import { pixMutationAllowed } from "./asaasPixProductionPilotPolicy.js";
import { HISTORIC_CARD_CHECKOUT } from "./asaasPixMonthlyAccessPolicy.js";
import { pool } from "../../database/database.js";
import { AppError } from "../../utils/AppError.js";

/**
 * Reserva local de uma mensalidade PIX. Este módulo NÃO chama o Asaas,
 * NÃO ativa assinaturas e NÃO altera bloqueios.
 *
 * Não registra um gateway_payment_id antes de o gateway responder.
 * Uma reserva sem ID externo jamais deve ocasionar repetição automática de POST.
 */
export type ReservePixMonthlyInput = {
  ownerUserId: string;
  subscriptionId: string;
  dueDate: string; // YYYY-MM-DD; competência validada pelo chamador
};

export type PixMonthlyReservation = {
  id: string;
  ownerUserId: string;
  subscriptionId: string;
  restaurantId: string | null;
  amount: number;
  dueDate: string;
  status: "PENDING";
  gatewayPaymentId: string | null;
  reused: boolean;
};

type SubscriptionRow = {
  id: string;
  owner_user_id: string;
  restaurant_id: string | null;
  status: string;
  monthly_price: string;
  next_billing_date: string;
  asaas_subscription_id: string | null;
};

type PaymentRow = {
  id: string;
  owner_user_id: string;
  subscription_id: string;
  restaurant_id: string | null;
  amount: string;
  due_date: string;
  status: string;
  gateway_provider: string;
  gateway_payment_id: string | null;
  gateway_response: unknown;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ORIGIN = "SERVIU_PIX_MONTHLY_V1";

function assertDate(value: string): void {
  if (!DATE.test(value)) throw new AppError("Data PIX inválida", 400);
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new AppError("Data PIX inválida", 400);
  }
}

function cents(value: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) {
    throw new AppError("Preço mensal inválido", 409);
  }
  const [whole, decimals = ""] = value.split(".");
  const result = Number(whole) * 100 + Number(decimals.padEnd(2, "0"));
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new AppError("Preço mensal inválido", 409);
  }
  return result;
}

function hasOurMarker(value: unknown): boolean {
  return typeof value === "object" && value !== null &&
    "origin" in value && (value as { origin?: unknown }).origin === ORIGIN;
}

/**
 * Chamar apenas após a API validar o usuário autenticado.
 * Uso inicial EXCLUSIVAMENTE em Sandbox, com flag opt-in separada.
 * A reserva não é um disparo para chamar o gateway automaticamente.
 */
export async function reservePixMonthlyPayment(
  input: ReservePixMonthlyInput,
): Promise<PixMonthlyReservation> {
  if (!pixMutationAllowed(input.ownerUserId) ||
      process.env.ASAAS_PIX_MONTHLY_CREATION_ENABLED !== "true") {
    throw new AppError("Reserva PIX mensal desabilitada fora do Sandbox", 403);
  }
  if (!UUID.test(input.ownerUserId) || !UUID.test(input.subscriptionId)) {
    throw new AppError("Proprietário ou assinatura inválidos", 400);
  }
  assertDate(input.dueDate);
  await assertProductionPixDatabase(input.ownerUserId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // A ordem é a mesma para múltiplas reservas: proprietário -> assinatura.
    // O bloqueio serializa solicitações concorrentes do mesmo proprietário.
    const owner = await client.query<{ id: string }>(
      "SELECT id FROM users WHERE id = $1 AND role = 'RESTAURANT_OWNER' FOR UPDATE",
      [input.ownerUserId],
    );
    if (owner.rowCount !== 1) {
      throw new AppError("Proprietário não encontrado", 404);
    }

    const subscription = await client.query<SubscriptionRow>(`
      SELECT id, owner_user_id, restaurant_id, status,
             monthly_price::text, next_billing_date::text,
             asaas_subscription_id
      FROM subscriptions
      WHERE id = $1 AND owner_user_id = $2
      FOR UPDATE
    `, [input.subscriptionId, input.ownerUserId]);
    const s = subscription.rows[0];
    if (!s) throw new AppError("Assinatura não encontrada", 404);
    if (s.asaas_subscription_id !== null) {
      throw new AppError("Assinatura de cartão recorrente não aceita PIX avulso", 409);
    }
    if (s.status !== "PENDING" && s.status !== "ACTIVE") {
      throw new AppError("Assinatura não elegível para reserva PIX", 409);
    }
    // Não permitir arbitrariamente criar PIX em meses diferentes.
    if (s.next_billing_date.slice(0, 10) !== input.dueDate) {
      throw new AppError("Vencimento diferente do ciclo da assinatura", 409);
    }

    // Evita criar PIX para proprietário com checkout recorrente já pago.
    const recurring = await client.query(`
      SELECT 1 FROM asaas_checkout_sessions c
      WHERE c.owner_user_id = $1 AND c.status = 'PAID'
        AND c.asaas_subscription_id IS NOT NULL AND NOT (${HISTORIC_CARD_CHECKOUT})
      LIMIT 1
    `, [input.ownerUserId]);
    if (recurring.rowCount) {
      throw new AppError("Proprietário já possui contratação recorrente", 409);
    }

    const amountCents = cents(s.monthly_price);
    const existing = await client.query<PaymentRow>(`
      SELECT id, owner_user_id, subscription_id, restaurant_id,
             amount::text, due_date::text, status, gateway_provider,
             gateway_payment_id, gateway_response
      FROM payments
      WHERE subscription_id = $1
        AND EXTRACT(YEAR FROM due_date) = EXTRACT(YEAR FROM $2::date)
        AND EXTRACT(MONTH FROM due_date) = EXTRACT(MONTH FROM $2::date)
        AND status <> 'CANCELED'
      FOR UPDATE
    `, [s.id, input.dueDate]);

    if (existing.rows.length > 1) {
      throw new AppError("Competência com cobranças conflitantes", 409);
    }

    const previous = existing.rows[0];
    if (previous) {
      if (!hasOurMarker(previous.gateway_response) ||
          previous.owner_user_id !== input.ownerUserId ||
          previous.subscription_id !== s.id ||
          previous.gateway_provider !== "ASAAS" ||
          previous.status !== "PENDING" ||
          previous.due_date.slice(0, 10) !== input.dueDate ||
          cents(previous.amount) !== amountCents) {
        throw new AppError("Competência já ocupada; revisão necessária", 409);
      }
      await client.query("COMMIT");
      return {
        id: previous.id,
        ownerUserId: previous.owner_user_id,
        subscriptionId: previous.subscription_id,
        restaurantId: previous.restaurant_id,
        amount: amountCents / 100,
        dueDate: input.dueDate,
        status: "PENDING",
        gatewayPaymentId: previous.gateway_payment_id,
        reused: true,
      };
    }

    const restaurant = await client.query<{ id: string }>(`
      SELECT id FROM restaurants
      WHERE owner_user_id = $1
      ORDER BY created_at, id
      LIMIT 1
    `, [input.ownerUserId]);
    const restaurantId = s.restaurant_id ?? restaurant.rows[0]?.id ?? null;
    if (!restaurantId) {
      throw new AppError("Proprietário ainda não possui restaurante", 409);
    }

    const inserted = await client.query<{ id: string }>(`
      INSERT INTO payments (
        owner_user_id, restaurant_id, subscription_id,
        amount, due_date, status, gateway_provider,
        gateway_response
      ) VALUES (
        $1, $2, $3, $4::numeric, $5::date,
        'PENDING', 'ASAAS', $6::jsonb
      ) RETURNING id
    `, [
      input.ownerUserId, restaurantId, s.id,
      s.monthly_price, input.dueDate,
      JSON.stringify({ origin: ORIGIN, stage: "RESERVED" }),
    ]);
    await client.query("COMMIT");
    return {
      id: inserted.rows[0]!.id,
      ownerUserId: input.ownerUserId,
      subscriptionId: s.id,
      restaurantId,
      amount: amountCents / 100,
      dueDate: input.dueDate,
      status: "PENDING",
      gatewayPaymentId: null,
      reused: false,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
