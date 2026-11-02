
import { pool } from "../database/database.js";
import { AppError } from "../utils/AppError.js";

export type CheckoutSessionStatus =
  | "CREATING"
  | "PENDING"
  | "PAID"
  | "CANCELED"
  | "EXPIRED"
  | "FAILED";

export type AsaasCheckoutSession = {
  id: string;
  owner_user_id: string;
  restaurant_id: string;
  plan_id: string;
  subscription_id: string | null;
  amount: number;
  asaas_checkout_id: string | null;
  asaas_subscription_id: string | null;
  status: CheckoutSessionStatus;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type ReserveCheckoutData = {
  ownerUserId: string;
  restaurantId: string;
  planId: string;
  amount: number;
};

const checkoutColumns = `
  id,
  owner_user_id,
  restaurant_id,
  plan_id,
  subscription_id,
  amount::float AS amount,
  asaas_checkout_id,
  asaas_subscription_id,
  status,
  expires_at,
  created_at,
  updated_at
`;

/* =========================================================
   RESERVAR CHECKOUT
   Evita solicitações simultâneas para o mesmo restaurante.
   ========================================================= */

export async function reserveAsaasCheckoutSession(
  data: ReserveCheckoutData,
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Serializa a criação de checkouts desse restaurante.
    await client.query(
      `
      SELECT pg_advisory_xact_lock(
        hashtext($1::text),
        hashtext($2::text)
      )
      `,
      [data.ownerUserId, data.restaurantId],
    );

    // Confirma que o restaurante pertence ao proprietário.
    const restaurantResult = await client.query(
      `
      SELECT id
      FROM restaurants
      WHERE id = $1
        AND owner_user_id = $2
      `,
      [data.restaurantId, data.ownerUserId],
    );

    if (restaurantResult.rowCount === 0) {
      throw new AppError(
        "Restaurante não encontrado para este usuário",
        404,
      );
    }

    // Não cria outra assinatura se já existe uma
    // assinatura não cancelada na estrutura atual.
    const subscriptionResult = await client.query(
      `
      SELECT id
      FROM subscriptions
      WHERE owner_user_id = $1
        AND status <> 'CANCELED'
      LIMIT 1
      `,
      [data.ownerUserId],
    );

    if (subscriptionResult.rowCount !== 0) {
      throw new AppError(
        "Este usuário já possui uma assinatura cadastrada",
        409,
      );
    }

    const existingResult =
      await client.query<AsaasCheckoutSession>(
        `
        SELECT ${checkoutColumns}
        FROM asaas_checkout_sessions
        WHERE restaurant_id = $1
          AND status IN ('CREATING', 'PENDING')
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
        `,
        [data.restaurantId],
      );

    const existing = existingResult.rows[0];

    if (existing) {
      if (existing.status === "CREATING") {
        throw new AppError(
          "Um checkout já está sendo preparado para este restaurante",
          409,
        );
      }

      const isExpired =
        !existing.expires_at ||
        new Date(existing.expires_at).getTime() <= Date.now();

      if (!isExpired) {
        // Mesmo plano: aproveita o checkout anterior.
        if (
          existing.plan_id === data.planId &&
          existing.amount === data.amount &&
          existing.asaas_checkout_id
        ) {
          await client.query("COMMIT");

          return {
            session: existing,
            reused: true,
          };
        }

        throw new AppError(
          "Já existe um checkout pendente para este restaurante",
          409,
        );
      }

      // Expirou localmente: não pode mais ser reutilizado.
      // O estado final do gateway será conciliado por webhook.
      await client.query(
        `
        UPDATE asaas_checkout_sessions
        SET
          status = 'EXPIRED',
          updated_at = NOW()
        WHERE id = $1
          AND status = 'PENDING'
        `,
        [existing.id],
      );
    }

    const result = await client.query<AsaasCheckoutSession>(
      `
      INSERT INTO asaas_checkout_sessions (
        owner_user_id,
        restaurant_id,
        plan_id,
        amount,
        status,
        expires_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        'CREATING',
        NOW() + INTERVAL '60 minutes'
      )
      RETURNING ${checkoutColumns}
      `,
      [
        data.ownerUserId,
        data.restaurantId,
        data.planId,
        data.amount,
      ],
    );

    await client.query("COMMIT");

    return {
      session: result.rows[0]!,
      reused: false,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/* =========================================================
   REGISTRAR CHECKOUT CRIADO PELO ASAAS
   ========================================================= */

export async function markAsaasCheckoutCreated(
  sessionId: string,
  asaasCheckoutId: string,
) {
  const result = await pool.query<AsaasCheckoutSession>(
    `
    UPDATE asaas_checkout_sessions
    SET
      asaas_checkout_id = $2,
      status = 'PENDING',
      updated_at = NOW()
    WHERE id = $1
      AND status = 'CREATING'
    RETURNING ${checkoutColumns}
    `,
    [sessionId, asaasCheckoutId],
  );

  return result.rows[0];
}

/* =========================================================
   REGISTRAR FALHA NA CRIAÇÃO
   Usar somente quando houver certeza de que o checkout
   não foi criado no gateway.
   ========================================================= */

export async function markAsaasCheckoutFailed(
  sessionId: string,
) {
  const result = await pool.query<AsaasCheckoutSession>(
    `
    UPDATE asaas_checkout_sessions
    SET
      status = 'FAILED',
      updated_at = NOW()
    WHERE id = $1
      AND status = 'CREATING'
    RETURNING ${checkoutColumns}
    `,
    [sessionId],
  );

  return result.rows[0];
}

/* =========================================================
   BUSCAR CHECKOUT LOCAL
   ========================================================= */

export async function findAsaasCheckoutSessionById(
  sessionId: string,
) {
  const result = await pool.query<AsaasCheckoutSession>(
    `
    SELECT ${checkoutColumns}
    FROM asaas_checkout_sessions
    WHERE id = $1
    `,
    [sessionId],
  );

  return result.rows[0];
}

/* =========================================================
   BUSCAR PELO ID DO ASAAS
   Usado na conciliação dos webhooks.
   ========================================================= */

export async function findAsaasCheckoutByGatewayId(
  asaasCheckoutId: string,
) {
  const result = await pool.query<AsaasCheckoutSession>(
    `
    SELECT ${checkoutColumns}
    FROM asaas_checkout_sessions
    WHERE asaas_checkout_id = $1
    `,
    [asaasCheckoutId],
  );

  return result.rows[0];
}
