import {legacyCheckoutAllowed,legacyPaymentAllowed,legacyPaymentAllowedLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";

import { pool } from "../../database/database.js";

type AsaasPayment = {
  id: string;
  checkoutSession?: string | null;
  subscription?: string | null;
  customer?: string | null;
  status: string;
  deleted?: boolean;
  value: number;
};

type AsaasSubscription = {
  id: string;
  customer: string;
  status: string;
  value: number;
  cycle: string;
  nextDueDate: string;
};

type CheckoutRow = {
  id: string;
  restaurant_id: string;
  owner_user_id: string;
  status: string;
  amount: number;
  subscription_id: string | null;
  asaas_subscription_id: string | null;
  asaas_customer_id: string | null;
  plan_name: string;
  plan_price: number;
  plan_active: boolean;
};

type ExistingSubscription = {
  id: string;
  status: string;
  asaas_subscription_id: string | null;
};

type ReconciliationResult = {
  linked: boolean;
  reason?: string;
  subscriptionId?: string;
  created?: boolean;
};

function sameMoney(a: number, b: number) {
  return Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100);
}

async function getAsaas<T>(path: string): Promise<T> {
  const baseUrl = getAsaasAccessBaseUrl();

  const apiKey = process.env.ASAAS_API_KEY;

  if (!apiKey) {
    throw new Error("ASAAS_API_KEY nao configurada");
  }

  const response = await fetch(
    `${baseUrl}${path}`,
    {
      method: "GET",
      headers: {
        access_token: apiKey,
        Accept: "application/json",
        "User-Agent": "Serviu API",
      },
      signal: AbortSignal.timeout(12000),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Falha na consulta Asaas: HTTP ${response.status}`,
    );
  }

  return (await response.json()) as T;
}

/**
 * Concilia uma cobrança real do Asaas com a sessão
 * de checkout paga no Serviu.
 *
 * Não considera PAYMENT_PENDING como pagamento quitado.
 * A ativação inicial depende de CHECKOUT_PAID autenticado
 * e de uma assinatura ACTIVE confirmada na API.
 */
export async function reconcileAsaasPaymentById(
  paymentId: string,
): Promise<ReconciliationResult> {
  if (!/^pay_[a-zA-Z0-9_]+$/.test(paymentId)) {
    return {
      linked: false,
      reason: "ID de cobrança inválido",
    };
  }

  // Não confiar apenas nos dados recebidos no webhook.
  const payment = await getAsaas<AsaasPayment>(
    `/payments/${encodeURIComponent(paymentId)}`,
  );

  if (
    payment.id !== paymentId ||
    payment.deleted === true ||
    !payment.checkoutSession ||
    !payment.subscription ||
    !payment.customer
  ) {
    return {
      linked: false,
      reason: "Cobrança sem vínculo completo",
    };
  }

  if (
    !["PENDING", "CONFIRMED", "RECEIVED"].includes(
      payment.status,
    )
  ) {
    return {
      linked: false,
      reason: "Status de cobrança não elegível",
    };
  }

  const subscription = await getAsaas<AsaasSubscription>(
    `/subscriptions/${encodeURIComponent(
      payment.subscription,
    )}`,
  );

  if (
    subscription.id !== payment.subscription ||
    subscription.customer !== payment.customer ||
    subscription.status !== "ACTIVE" ||
    subscription.cycle !== "MONTHLY" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(
      subscription.nextDueDate,
    ) ||
    !sameMoney(subscription.value, payment.value)
  ) {
    return {
      linked: false,
      reason: "Dados da assinatura incompatíveis",
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // The switch executor locks owner -> subscription -> checkout. Serialize
    // the legacy write with that owner first, then recheck eligibility after
    // obtaining the lock. Never hold the checkout lock while waiting for owner.
    let lockedOwner: string | null = null;
    if (process.env.ASAAS_ENV === "production") {
      await client.query("SET LOCAL lock_timeout = '5s'");
      const candidates = await client.query<{ id: string }>(`
        SELECT u.id FROM users u
        JOIN asaas_checkout_sessions c ON c.owner_user_id=u.id
        WHERE c.asaas_checkout_id=$1 AND u.role='RESTAURANT_OWNER'
          AND (${legacyCheckoutAllowed("c")})
        FOR UPDATE OF u
      `, [payment.checkoutSession]);
      if (candidates.rows.length !== 1 || !candidates.rows[0]) {
        await client.query("COMMIT");
        return { linked:false, reason:"Checkout legado não elegível" };
      }
      lockedOwner = candidates.rows[0].id;
    }

    const checkoutResult = await client.query<CheckoutRow>(
      `
      SELECT
        c.id,
        c.restaurant_id,
        c.owner_user_id,
        c.status,
        c.amount::float AS amount,
        c.subscription_id,
        c.asaas_subscription_id,
        c.asaas_customer_id,
        p.name AS plan_name,
        p.monthly_price::float AS plan_price,
        p.is_active AS plan_active
      FROM asaas_checkout_sessions c
      JOIN plans p ON p.id = c.plan_id
      JOIN restaurants r
        ON r.id = c.restaurant_id
       AND r.owner_user_id = c.owner_user_id
      WHERE c.asaas_checkout_id = $1 AND (${legacyCheckoutAllowed("c")})
      FOR UPDATE OF c
      `,
      [payment.checkoutSession],
    );

    const checkout = checkoutResult.rows[0];

    if (
      checkoutResult.rows.length !== 1 ||
      !checkout ||
      (lockedOwner !== null && checkout.owner_user_id !== lockedOwner) ||
      checkout.status !== "PAID" ||
      !(await legacyPaymentAllowedLocked(client, checkout.owner_user_id, paymentId)) ||
      !checkout.plan_active ||
      !sameMoney(checkout.amount, payment.value) ||
      !sameMoney(checkout.amount, checkout.plan_price)
    ) {
      await client.query("COMMIT");

      return {
        linked: false,
        reason: "Checkout não elegível",
      };
    }

    // A notificação de pagamento do checkout
    // precisa existir e corresponder à sessão local.
    const paidEvent = await client.query(
      `
      SELECT 1
      FROM asaas_webhook_events
      WHERE event_name = 'CHECKOUT_PAID'
        AND processed_at IS NOT NULL
        AND payload -> 'checkout' ->> 'id' = $1
        AND payload -> 'checkout' ->> 'externalReference' = $2
      LIMIT 1
      `,
      [payment.checkoutSession, checkout.id],
    );

    if (paidEvent.rowCount === 0) {
      await client.query("COMMIT");

      return {
        linked: false,
        reason: "CHECKOUT_PAID ainda não confirmado",
      };
    }

    if (
      (checkout.asaas_customer_id &&
        checkout.asaas_customer_id !== payment.customer) ||
      (checkout.asaas_subscription_id &&
        checkout.asaas_subscription_id !== subscription.id)
    ) {
      throw new Error(
        "Checkout possui vínculo Asaas divergente",
      );
    }

    const existingResult =
      await client.query<ExistingSubscription>(
        `
        SELECT id, status, asaas_subscription_id
        FROM subscriptions
        WHERE restaurant_id = $1
        FOR UPDATE
        `,
        [checkout.restaurant_id],
      );

    const existing = existingResult.rows[0];
    let localSubscriptionId: string;
    let created = false;

    if (existing) {
      // Não substituir outra assinatura existente.
      if (
        existing.asaas_subscription_id !== subscription.id ||
        (checkout.subscription_id &&
          checkout.subscription_id !== existing.id)
      ) {
        throw new Error(
          "Restaurante já possui outra assinatura",
        );
      }

      // Não reativar uma assinatura cancelada
      // ou inadimplente por causa de evento antigo.
      localSubscriptionId = existing.id;
    } else {
      if (checkout.subscription_id) {
        throw new Error(
          "Checkout referencia assinatura inexistente",
        );
      }

      const inserted = await client.query<{ id: string }>(
        `
        INSERT INTO subscriptions (
          owner_user_id,
          restaurant_id,
          status,
          plan_name,
          monthly_price,
          started_at,
          next_billing_date,
          asaas_subscription_id
        )
        VALUES (
          $1,
          $2,
          'ACTIVE',
          $3,
          $4,
          CURRENT_DATE,
          $5::date,
          $6
        )
        RETURNING id
        `,
        [
          checkout.owner_user_id,
          checkout.restaurant_id,
          checkout.plan_name,
          checkout.amount,
          subscription.nextDueDate,
          subscription.id,
        ],
      );

      localSubscriptionId = inserted.rows[0]!.id;
      created = true;
    }

    await client.query(
      `
      UPDATE asaas_checkout_sessions
      SET
        subscription_id = $2,
        asaas_subscription_id = $3,
        asaas_customer_id = $4,
        updated_at = NOW()
      WHERE id = $1
      `,
      [
        checkout.id,
        localSubscriptionId,
        subscription.id,
        payment.customer,
      ],
    );

    await client.query("COMMIT");

    return {
      linked: true,
      subscriptionId: localSubscriptionId,
      created,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Recuperação pontual para eventos de cobrança
 * que chegaram antes do CHECKOUT_PAID.
 *
 * Limitada aos eventos recentes do Sandbox.
 */
export async function reconcileStoredAsaasPayments(
  checkoutId: string,
): Promise<void> {
  // Avoid even read-only gateway calls for a checkout or payment owned by
  // the method-change executor. The writer rechecks under transactional locks.
  const production = process.env.ASAAS_ENV === "production";
  const result = await pool.query<{ payment_id: string }>(
    `
    SELECT DISTINCT
      e.payload -> 'payment' ->> 'id' AS payment_id
    FROM asaas_webhook_events e
    WHERE e.event_name LIKE 'PAYMENT_%'
      AND e.created_at >= NOW() - INTERVAL '2 days'
      AND (e.payload -> 'payment' ->> 'id') ~ '^pay_[A-Za-z0-9_]+$'
      AND e.payload -> 'payment' ->> 'checkoutSession' = $1
      ${production ? `AND (${legacyPaymentAllowed("e")})
        AND EXISTS (SELECT 1 FROM asaas_checkout_sessions c
          WHERE c.asaas_checkout_id=$1 AND (${legacyCheckoutAllowed("c")}))` : ""}
    LIMIT 10
    `,
    [checkoutId],
  );

  for (const row of result.rows) {
    const reconciliation =
      await reconcileAsaasPaymentById(row.payment_id);

    if (reconciliation.linked) {
      return;
    }
  }
}
