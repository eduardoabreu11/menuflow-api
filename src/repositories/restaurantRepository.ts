
import type { PoolClient } from "pg";

import { pool } from "../database/database.js";
import { AppError } from "../utils/AppError.js";
import { pixEntitlementProof, pixEntitlementEnabled } from "../services/asaas/asaasPixMonthlyAccessPolicy.js";

/* =====================================================
   TIPOS
===================================================== */

export type CreateRestaurantData = {
  owner_user_id: string;
  name: string;
  slug: string;
  description?: string | undefined;
  logo_url?: string | undefined;
  whatsapp?: string | undefined;
  phone?: string | undefined;
  address?: string | undefined;
  opening_hours?: string | undefined;
};

export type UpdateRestaurantData = {
  name: string;
  slug: string;
  description?: string | undefined;
  logo_url?: string | undefined;
  whatsapp?: string | undefined;
  phone?: string | undefined;
  address?: string | undefined;
  opening_hours?: string | undefined;
};

type RestaurantCountRow = {
  total: string;
};

type OwnerPlanRow = {
  max_restaurants: number;
};

/* =====================================================
   LISTAR RESTAURANTES
===================================================== */

export async function listRestaurants() {
  const result = await pool.query(`
    SELECT
      restaurants.*,
      users.name AS owner_name,
      users.email AS owner_email

    FROM restaurants

    INNER JOIN users
      ON users.id = restaurants.owner_user_id

    WHERE restaurants.status IS DISTINCT FROM 'INACTIVE'

    ORDER BY restaurants.created_at DESC
  `);

  return result.rows;
}

/* =====================================================
   LISTAR RESTAURANTES DO PROPRIETÁRIO
===================================================== */

export async function listRestaurantsForOwner(
  ownerUserId: string,
) {
  const result = await pool.query(
    `
    SELECT
      restaurants.*,
      users.name AS owner_name,
      users.email AS owner_email

    FROM restaurants

    INNER JOIN users
      ON users.id = restaurants.owner_user_id

    WHERE restaurants.owner_user_id = $1
      AND restaurants.status IS DISTINCT FROM 'INACTIVE'

    ORDER BY restaurants.created_at DESC
    `,
    [ownerUserId],
  );

  return result.rows;
}

/* =====================================================
   BUSCAR RESTAURANTE POR ID
===================================================== */

export async function findRestaurantById(
  id: string,
) {
  const result = await pool.query(
    `
    SELECT
      restaurants.*,
      users.name AS owner_name,
      users.email AS owner_email

    FROM restaurants

    INNER JOIN users
      ON users.id = restaurants.owner_user_id

    WHERE restaurants.id = $1
      AND restaurants.status IS DISTINCT FROM 'INACTIVE'
    `,
    [id],
  );

  return result.rows[0];
}

/* =====================================================
   BUSCAR RESTAURANTE DO PROPRIETÁRIO
===================================================== */

export async function findRestaurantByIdForOwner(
  id: string,
  ownerUserId: string,
) {
  const result = await pool.query(
    `
    SELECT
      restaurants.*,
      users.name AS owner_name,
      users.email AS owner_email

    FROM restaurants

    INNER JOIN users
      ON users.id = restaurants.owner_user_id

    WHERE restaurants.id = $1
      AND restaurants.owner_user_id = $2
      AND restaurants.status IS DISTINCT FROM 'INACTIVE'
    `,
    [id, ownerUserId],
  );

  return result.rows[0];
}

/* =====================================================
   BUSCAR RESTAURANTE POR SLUG
===================================================== */

export async function findRestaurantBySlugForOwner(
  slug: string,
  ownerUserId: string,
) {
  const result = await pool.query(
    `SELECT * FROM restaurants
     WHERE owner_user_id = $1 AND lower(trim(slug)) = lower(trim($2))
       AND status IS DISTINCT FROM 'INACTIVE'
     LIMIT 1`,
    [ownerUserId, slug],
  );
  return result.rows[0];
}

/* =====================================================
   BUSCAR RESTAURANTE PELO CLIENTE ASAAS
===================================================== */

export async function findRestaurantByAsaasCustomerId(
  asaasCustomerId: string,
) {
  const result = await pool.query(
    `
    SELECT *
    FROM restaurants
    WHERE asaas_customer_id = $1
    `,
    [asaasCustomerId],
  );

  return result.rows[0];
}

/* =====================================================
   CRIAR RESTAURANTE

   REGRAS DO SERVIU:

   - A assinatura pertence ao proprietário.
   - O primeiro restaurante pode ser criado
     antes da contratação.
   - Restaurantes adicionais exigem
     assinatura ACTIVE.
   - O limite vem de plans.max_restaurants.
   - Restaurantes BLOCKED também contam.
   - O MASTER também respeita o limite.
   - Cadastros simultâneos são serializados
     pelo bloqueio da linha do proprietário.

   IMPORTANTE:

   Esta função controla o CADASTRO.
   A autorização para operar o restaurante
   deve continuar sendo verificada pelos
   serviços de acesso.
===================================================== */

export async function createRestaurant(
  data: CreateRestaurantData,
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /* =================================================
       1. BLOQUEAR O PROPRIETÁRIO

       Duas operações de criação para o mesmo
       proprietário passam por esta linha.

       Isso impede que ambas contem a mesma
       quantidade de restaurantes simultaneamente.
    ================================================= */

    const ownerResult = await client.query(
      `
      SELECT id
      FROM users
      WHERE id = $1
      FOR UPDATE
      `,
      [data.owner_user_id],
    );

    if (ownerResult.rowCount === 0) {
      throw new AppError(
        "Proprietário não encontrado",
        404,
      );
    }

    /* =================================================
       2. CONTAR RESTAURANTES EXISTENTES

       Todos os restaurantes consomem uma vaga,
       inclusive os bloqueados.
    ================================================= */

    const countResult =
      await client.query<RestaurantCountRow>(
        `
        SELECT COUNT(*)::text AS total
        FROM restaurants
        WHERE owner_user_id = $1
          AND status IS DISTINCT FROM 'INACTIVE'
        `,
        [data.owner_user_id],
      );

    const totalRestaurants = Number(
      countResult.rows[0]?.total ?? 0,
    );

    /* =================================================
       3. VALIDAR LIMITE DO PLANO

       Permite o primeiro restaurante para
       que o usuário consiga contratar o plano.

       A partir do segundo, exige assinatura
       ativa e plano vinculado ao checkout pago.
    ================================================= */

    if (totalRestaurants >= 1) {
      const planResult =
        await client.query<OwnerPlanRow>(
          `
          SELECT
            p.max_restaurants

          FROM subscriptions s

          INNER JOIN asaas_checkout_sessions c
            ON c.subscription_id = s.id
           AND c.owner_user_id = s.owner_user_id
           AND c.asaas_subscription_id =
               s.asaas_subscription_id
           AND c.status = 'PAID'

          INNER JOIN plans p
            ON p.id = c.plan_id

          WHERE s.owner_user_id = $1
            AND s.status = 'ACTIVE'
            AND s.asaas_subscription_id IS NOT NULL

          ORDER BY
            c.created_at DESC,
            c.id DESC

          LIMIT 1
          `,
          [data.owner_user_id],
        );

      let plan = planResult.rows[0];
      // PIX must prove the applied current period inside the owner lock. Card query unchanged.
      if (!plan && pixEntitlementEnabled()) {
        const pix = await client.query<OwnerPlanRow>(`
          SELECT p.max_restaurants FROM subscriptions s
          JOIN plans p ON LOWER(TRIM(p.name))=LOWER(TRIM(s.plan_name))
          WHERE s.owner_user_id=$1 AND s.status='ACTIVE' AND ${pixEntitlementProof()}
          LIMIT 2
        `, [data.owner_user_id]);
        if (pix.rows.length===1) plan=pix.rows[0];
      }

      if (!plan) {
        throw new AppError(
          "É necessária uma assinatura ativa para cadastrar outros restaurantes",
          403,
        );
      }

      const maxRestaurants = Number(
        plan.max_restaurants,
      );

      if (
        !Number.isInteger(maxRestaurants) ||
        maxRestaurants < 1
      ) {
        throw new AppError(
          "O plano possui um limite de restaurantes inválido",
          409,
        );
      }

      if (
        totalRestaurants >= maxRestaurants
      ) {
        throw new AppError(
          `Seu plano permite no máximo ${maxRestaurants} restaurante(s)`,
          409,
        );
      }
    }

    /* =================================================
       4. CRIAR RESTAURANTE

       O INSERT ocorre na mesma transação
       utilizada para contar os restaurantes.
    ================================================= */

    const result = await client.query(
      `
      INSERT INTO restaurants (
        owner_user_id,
        name,
        slug,
        description,
        logo_url,
        whatsapp,
        phone,
        address,
        opening_hours
      )
      VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9
      )
      RETURNING *
      `,
      [
        data.owner_user_id,
        data.name,
        data.slug,
        data.description ?? null,
        data.logo_url ?? null,
        data.whatsapp ?? null,
        data.phone ?? null,
        data.address ?? null,
        data.opening_hours ?? null,
      ],
    );

    await client.query("COMMIT");

    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/* =====================================================
   ATUALIZAR RESTAURANTE
===================================================== */

export async function updateRestaurant(
  id: string,
  data: UpdateRestaurantData,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      name = $1,
      slug = $2,
      description = $3,
      logo_url = $4,
      whatsapp = $5,
      phone = $6,
      address = $7,
      opening_hours = $8,
      updated_at = NOW()

    WHERE id = $9

    RETURNING *
    `,
    [
      data.name,
      data.slug,
      data.description ?? null,
      data.logo_url ?? null,
      data.whatsapp ?? null,
      data.phone ?? null,
      data.address ?? null,
      data.opening_hours ?? null,
      id,
    ],
  );

  return result.rows[0];
}

/* =====================================================
   ATUALIZAR RESTAURANTE DO PROPRIETÁRIO
===================================================== */

export async function updateRestaurantForOwner(
  id: string,
  ownerUserId: string,
  data: UpdateRestaurantData,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      name = $1,
      slug = $2,
      description = $3,
      logo_url = $4,
      whatsapp = $5,
      phone = $6,
      address = $7,
      opening_hours = $8,
      updated_at = NOW()

    WHERE id = $9
      AND owner_user_id = $10

    RETURNING *
    `,
    [
      data.name,
      data.slug,
      data.description ?? null,
      data.logo_url ?? null,
      data.whatsapp ?? null,
      data.phone ?? null,
      data.address ?? null,
      data.opening_hours ?? null,
      id,
      ownerUserId,
    ],
  );

  return result.rows[0];
}

/* =====================================================
   ATUALIZAR CLIENTE ASAAS
===================================================== */

export async function updateRestaurantAsaasCustomerId(
  id: string,
  asaasCustomerId: string,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      asaas_customer_id = $2,
      updated_at = NOW()

    WHERE id = $1

    RETURNING *
    `,
    [id, asaasCustomerId],
  );

  return result.rows[0];
}

/* =====================================================
   BLOQUEIO ADMINISTRATIVO INDIVIDUAL

   - Registra bloqueio administrativo.
   - Preserva bloqueio financeiro existente.
===================================================== */

export async function blockRestaurant(
  id: string,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      status = 'BLOCKED',

      admin_blocked_at = COALESCE(
        admin_blocked_at,
        NOW()
      ),

      updated_at = NOW()

    WHERE id = $1
      AND status IN ('ACTIVE', 'BLOCKED')

    RETURNING *
    `,
    [id],
  );

  return result.rows[0];
}

/* =====================================================
   ATIVAÇÃO ADMINISTRATIVA INDIVIDUAL

   - Remove apenas o bloqueio administrativo.
   - Não remove bloqueio financeiro.
===================================================== */

export async function activateRestaurant(
  id: string,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      admin_blocked_at = NULL,

      status = CASE
        WHEN billing_blocked_at IS NOT NULL
          THEN 'BLOCKED'
        ELSE 'ACTIVE'
      END,

      updated_at = NOW()

    WHERE id = $1
      AND status IN ('ACTIVE', 'BLOCKED')

    RETURNING *
    `,
    [id],
  );

  return result.rows[0];
}

/* =====================================================
   EXCLUIR RESTAURANTE

   ATENÇÃO:

   A chave estrangeira de subscriptions
   ainda precisa ser revisada para impedir
   exclusão em cascata da assinatura do dono.

   Não utilizar este método para excluir
   restaurante vinculado à assinatura antes
   dessa correção.
===================================================== */

export async function deleteRestaurant(id: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(
      `SELECT id, owner_user_id FROM restaurants
       WHERE id = $1 AND status IS DISTINCT FROM 'INACTIVE'`, [id],
    );
    if (!current.rows[0]) throw new AppError("Restaurante não encontrado", 404);
    const ownerId = current.rows[0].owner_user_id;
    // A criacao usa o mesmo lock, evitando contagens inconsistentes.
    await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [ownerId]);
    const subscription = await client.query(
      "SELECT id FROM subscriptions WHERE restaurant_id = $1 LIMIT 1", [id],
    );
    if (subscription.rows.length) {
      throw new AppError("Este restaurante está vinculado a uma assinatura. Não é possível excluí-lo sem revisar o vínculo financeiro.", 409);
    }
    const result = await client.query(
      `UPDATE restaurants
         SET status = 'INACTIVE', updated_at = NOW()
         WHERE id = $1 AND status IS DISTINCT FROM 'INACTIVE'
         RETURNING *`, [id],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/* =====================================================
   VERIFICAR PROPRIEDADE
===================================================== */

export async function userOwnsRestaurant(
  userId: string,
  restaurantId: string,
) {
  const result = await pool.query(
    `
    SELECT id
    FROM restaurants

    WHERE id = $1
      AND owner_user_id = $2
    `,
    [restaurantId, userId],
  );

  return Boolean(result.rows[0]);
}

/* =====================================================
   BLOQUEIO ADMINISTRATIVO POR PROPRIETÁRIO

   - Bloqueia restaurantes do proprietário.
   - Preserva bloqueios financeiros.
===================================================== */

export async function blockRestaurantsByOwnerUserId(
  ownerUserId: string,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      status = 'BLOCKED',

      admin_blocked_at = COALESCE(
        admin_blocked_at,
        NOW()
      ),

      updated_at = NOW()

    WHERE owner_user_id = $1
      AND status IN ('ACTIVE', 'BLOCKED')
      AND admin_blocked_at IS NULL

    RETURNING *
    `,
    [ownerUserId],
  );

  return result.rows;
}

/* =====================================================
   ATIVAÇÃO ADMINISTRATIVA POR PROPRIETÁRIO

   - Remove bloqueio administrativo.
   - Preserva bloqueio financeiro.
===================================================== */

export async function activateRestaurantsByOwnerUserId(
  ownerUserId: string,
) {
  const result = await pool.query(
    `
    UPDATE restaurants
    SET
      admin_blocked_at = NULL,

      status = CASE
        WHEN billing_blocked_at IS NOT NULL
          THEN 'BLOCKED'
        ELSE 'ACTIVE'
      END,

      updated_at = NOW()

    WHERE owner_user_id = $1
      AND status IN ('ACTIVE', 'BLOCKED')
      AND admin_blocked_at IS NOT NULL

    RETURNING *
    `,
    [ownerUserId],
  );

  return result.rows;
}

/* =====================================================
   BLOQUEIO FINANCEIRO INDIVIDUAL

   - Bloqueia somente o restaurante informado.
   - Preserva bloqueio administrativo.
   - Pode participar de transação externa.

   NOTA:

   O enforcement financeiro por proprietário
   ainda precisará ser adaptado para atingir
   todos os restaurantes da mesma assinatura.
===================================================== */

export async function blockRestaurantForRecurringBilling(
  id: string,
  client?: PoolClient,
) {
  const db = client ?? pool;

  const result = await db.query(
    `
    UPDATE restaurants
    SET
      status = 'BLOCKED',

      billing_blocked_at = COALESCE(
        billing_blocked_at,
        NOW()
      ),

      updated_at = NOW()

    WHERE id = $1
      AND status IN ('ACTIVE', 'BLOCKED')
      AND billing_blocked_at IS NULL

    RETURNING *
    `,
    [id],
  );

  return result.rows[0] ?? null;
}

/* =====================================================
   DESBLOQUEIO FINANCEIRO INDIVIDUAL

   - Remove somente o bloqueio financeiro.
   - Preserva bloqueio MASTER.
   - Pode participar de transação externa.
===================================================== */

export async function restoreRestaurantAfterRecurringBilling(
  id: string,
  client?: PoolClient,
) {
  const db = client ?? pool;

  const result = await db.query(
    `
    UPDATE restaurants
    SET
      billing_blocked_at = NULL,

      status = CASE
        WHEN admin_blocked_at IS NOT NULL
          THEN 'BLOCKED'
        ELSE 'ACTIVE'
      END,

      updated_at = NOW()

    WHERE id = $1
      AND status = 'BLOCKED'
      AND billing_blocked_at IS NOT NULL

    RETURNING *
    `,
    [id],
  );

  return result.rows[0] ?? null;
}
