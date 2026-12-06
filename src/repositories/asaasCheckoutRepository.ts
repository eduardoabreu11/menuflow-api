
import { pool } from "../database/database.js";
import { AppError } from "../utils/AppError.js";

/* =====================================================
   TIPOS
===================================================== */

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
  checkout_url: string | null;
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
  checkout_url,
  asaas_subscription_id,
  status,
  expires_at,
  created_at,
  updated_at
`;

/* =====================================================
   RESERVAR CHECKOUT ASAAS

   REGRAS:

   - Um proprietário possui uma assinatura.
   - O checkout usa um restaurante como
     referência técnica inicial.
   - Não cria checkout para outro usuário.
   - Não cria checkout quando já existe
     assinatura não cancelada.
   - Não permite dois checkouts ativos
     simultâneos para o mesmo proprietário.
   - Pode reutilizar um checkout existente
     do mesmo restaurante e plano.
   - Mantém transação PostgreSQL.
===================================================== */

export async function reserveAsaasCheckoutSession(
  data: ReserveCheckoutData,
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /* =================================================
       1. SERIALIZAR POR PROPRIETÁRIO

       Todos os checkouts do mesmo proprietário
       aguardam o bloqueio desta linha.

       Esta mesma linha também é utilizada
       no cadastro de restaurantes.
    ================================================= */

    const ownerResult = await client.query(
      `
      SELECT id
      FROM users
      WHERE id = $1
      FOR UPDATE
      `,
      [data.ownerUserId],
    );

    if (ownerResult.rowCount === 0) {
      throw new AppError(
        "Proprietário não encontrado",
        404,
      );
    }

    /* =================================================
       2. VALIDAR PROPRIEDADE DO RESTAURANTE
    ================================================= */

    const restaurantResult = await client.query(
      `
      SELECT id

      FROM restaurants

      WHERE id = $1
        AND owner_user_id = $2
      `,
      [
        data.restaurantId,
        data.ownerUserId,
      ],
    );

    if (restaurantResult.rowCount === 0) {
      throw new AppError(
        "Restaurante não encontrado para este usuário",
        404,
      );
    }

    /* =================================================
       3. IMPEDIR ASSINATURA DUPLICADA

       Considera ACTIVE, PENDING e OVERDUE.

       Assinaturas CANCELED não impedem uma
       nova contratação.
    ================================================= */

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

    /* =================================================
       3.1. BLOQUEAR NOVO CHECKOUT APÓS PAGAMENTO

       CHECKOUT_PAID pode chegar antes da criação da
       assinatura local. Nesse período, a conta não pode
       gerar outra compra só porque não há assinatura ainda.
    ================================================= */
    const paidUnlinked = await client.query(
      `
      SELECT id
      FROM asaas_checkout_sessions
      WHERE owner_user_id = $1
        AND status = 'PAID'
        AND subscription_id IS NULL
      LIMIT 1
      `,
      [data.ownerUserId],
    );

    if (paidUnlinked.rowCount !== 0) {
      throw new AppError(
        "Pagamento confirmado. Aguardando ativação da assinatura.",
        409,
      );
    }

    /* =================================================
       4. PROCURAR CHECKOUT PENDENTE DO PROPRIETÁRIO

       A busca é pelo proprietário, não apenas
       pelo restaurante.

       Isso evita checkouts simultâneos para
       restaurantes diferentes da mesma conta.
    ================================================= */

    const existingResult =
      await client.query<AsaasCheckoutSession>(
        `
        SELECT ${checkoutColumns}

        FROM asaas_checkout_sessions

        WHERE owner_user_id = $1
          AND status IN (
            'CREATING',
            'PENDING'
          )

        ORDER BY
          created_at DESC,
          id DESC

        LIMIT 1

        FOR UPDATE
        `,
        [data.ownerUserId],
      );

    const existing = existingResult.rows[0];

    /* =================================================
       5. TRATAR CHECKOUT EXISTENTE
    ================================================= */

    if (existing) {
      /* =============================================
         CHECKOUT AINDA SENDO CRIADO
      ============================================= */

      if (existing.status === "CREATING") {
        throw new AppError(
          "Já existe um checkout sendo preparado para este proprietário",
          409,
        );
      }

      /* =============================================
         VERIFICAR EXPIRAÇÃO
      ============================================= */

      const isExpired =
        !existing.expires_at ||
        new Date(existing.expires_at).getTime() <=
          Date.now();

      /* =============================================
         CHECKOUT AINDA VÁLIDO
      ============================================= */

      if (!isExpired) {
        /*
         * Se o checkout pertence a outro
         * restaurante do mesmo proprietário,
         * não iniciar outra assinatura.
         */
        if (
          existing.restaurant_id !==
          data.restaurantId
        ) {
          throw new AppError(
            "Este proprietário já possui um checkout pendente para outro restaurante",
            409,
          );
        }

        /*
         * Reutilizar somente se:
         * - Mesmo restaurante;
         * - Mesmo plano;
         * - Mesmo valor;
         * - ID Asaas existente.
         */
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
          "Já existe um checkout pendente para este proprietário",
          409,
        );
      }

      /* =============================================
         PENDING COM PRAZO LOCAL ENCERRADO

         O relógio local não comprova que o checkout
         já expirou no Asaas. O POST /checkouts pode
         ter sido concluído depois da reserva local.

         Não liberar uma segunda contratação até
         receber CHECKOUT_EXPIRED/CANCELED ou até
         uma conciliação externa verificável.
      ============================================= */
      throw new AppError(
        "O checkout anterior atingiu o prazo local. " +
          "Aguardando confirmação do Asaas antes de nova tentativa.",
        409,
      );
    }

    /* =================================================
       6. CRIAR RESERVA DO NOVO CHECKOUT

       O registro é associado ao proprietário,
       usando o restaurante somente como
       referência inicial do checkout.
    ================================================= */

    const result =
      await client.query<AsaasCheckoutSession>(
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

/* =====================================================
   REGISTRAR CHECKOUT CRIADO PELO ASAAS

   Somente atualiza uma reserva CREATING.
===================================================== */

export async function markAsaasCheckoutCreated(
  sessionId: string,
  asaasCheckoutId: string,
  checkoutUrl?: string,
) {
  const result =
    await pool.query<AsaasCheckoutSession>(
      `
      UPDATE asaas_checkout_sessions

      SET
        asaas_checkout_id = $2,
        checkout_url = COALESCE($3, checkout_url),
        status = CASE
          WHEN status = 'CREATING' THEN 'PENDING'
          ELSE status
        END,
        updated_at = NOW()

      WHERE id = $1
        AND (
          (
            status = 'CREATING'
            AND (
              asaas_checkout_id IS NULL
              OR asaas_checkout_id = $2
            )
          )
          OR (
            asaas_checkout_id = $2
            AND status IN ('PENDING', 'PAID')
          )
        )

      RETURNING ${checkoutColumns}
      `,
      [
        sessionId,
        asaasCheckoutId,
        checkoutUrl ?? null,
      ],
    );

  return result.rows[0];
}

/* =====================================================
   REGISTRAR FALHA NA CRIAÇÃO

   Somente marcar como FAILED quando houver
   certeza de que o Asaas rejeitou o checkout.
===================================================== */

export async function markAsaasCheckoutFailed(
  sessionId: string,
) {
  const result =
    await pool.query<AsaasCheckoutSession>(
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

/* =====================================================
   BUSCAR CHECKOUT LOCAL POR ID
===================================================== */

export async function findAsaasCheckoutSessionById(
  sessionId: string,
) {
  const result =
    await pool.query<AsaasCheckoutSession>(
      `
      SELECT ${checkoutColumns}

      FROM asaas_checkout_sessions

      WHERE id = $1
      `,
      [sessionId],
    );

  return result.rows[0];
}

/* =====================================================
   BUSCAR CHECKOUT PELO ID ASAAS

   Utilizado na conciliação de webhooks.
===================================================== */

export async function findAsaasCheckoutByGatewayId(
  asaasCheckoutId: string,
) {
  const result =
    await pool.query<AsaasCheckoutSession>(
      `
      SELECT ${checkoutColumns}

      FROM asaas_checkout_sessions

      WHERE asaas_checkout_id = $1
      `,
      [asaasCheckoutId],
    );

  return result.rows[0];
}
