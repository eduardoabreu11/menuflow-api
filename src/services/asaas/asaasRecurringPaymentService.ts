import {legacyPaymentAllowedLocked} from './asaasPaymentMethodLegacyIsolation.js';
import { classifyAsaasDeletion } from "./asaasDeletedPaymentPolicy.js";
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
import { pool } from "../../database/database.js";

type AsaasPayment = {
  id: string;
  subscription?: string | null;
  checkoutSession?: string | null;
  customer: string;
  status: string;
  deleted?: boolean;
  value: number;
  dueDate: string;
  originalDueDate?: string | null;
  paymentDate?: string | null;
  clientPaymentDate?: string | null;
  confirmedDate?: string | null;
  invoiceUrl?: string | null;
};

type AsaasSubscription = {
  id: string;
  customer: string;
  cycle: string;
  value: number;
  status: string;
};

type LocalStatus =
  | "PAID"
  | "PENDING"
  | "OVERDUE"
  | "CANCELED";

type LinkedSubscription = {
  id: string;
  owner_user_id: string;
  restaurant_id: string;
  monthly_price: number;
  asaas_checkout_id: string;
};

export type RecurringSyncResult = {
  handled: boolean;
  processed: boolean;
  duplicate?: boolean;
  reason?: string;
  paymentId?: string;
  status?: LocalStatus;
};



/* =====================================================
   FUNÇÕES AUXILIARES
===================================================== */

function moneyEquals(a: number, b: number): boolean {
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Math.round(a * 100) === Math.round(b * 100)
  );
}

function validDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value)
  );
}

function paymentStatus(
  gatewayStatus: string,
): LocalStatus | null {
  switch (gatewayStatus) {
    case "CONFIRMED":
    case "RECEIVED":
    case "RECEIVED_IN_CASH":
      return "PAID";

    case "PENDING":
      return "PENDING";

    case "OVERDUE":
      return "OVERDUE";

    case "DELETED":
    case "REFUNDED":
      return "CANCELED";

    default:
      // Outros estados financeiros precisam
      // de tratamento específico.
      return null;
  }
}

/* =====================================================
   CONSULTAR API ASAAS SANDBOX
===================================================== */

async function asaasGet<T>(path: string): Promise<T> {
  const baseUrl = getAsaasAccessBaseUrl();

  const apiKey = process.env.ASAAS_API_KEY;

  if (!apiKey) {
    throw new Error(
      "ASAAS_API_KEY não configurada",
    );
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
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) {
    throw new Error(
      `Consulta Asaas falhou: HTTP ${response.status}`,
    );
  }

  return (await response.json()) as T;
}

/* =====================================================
   SINCRONIZAR COBRANÇA RECORRENTE
===================================================== */

export async function syncAsaasRecurringPayment(
  paymentId: string,
  eventId?: string,
  options?: { onlyDeletedLocalId: string },
): Promise<RecurringSyncResult> {
  if (!/^pay_[A-Za-z0-9_]+$/.test(paymentId)) {
    throw new Error("ID de cobrança Asaas inválido");
  }

  /* =====================================================
     CONSULTAR PAGAMENTO NO ASAAS
  ===================================================== */

  const payment = await asaasGet<AsaasPayment>(
    `/payments/${encodeURIComponent(paymentId)}`,
  );

  if (payment.id !== paymentId) {
    throw new Error("ID da cobrança divergente");
  }

  if (!payment.subscription || !payment.customer) {
    return {
      handled: false,
      processed: false,
      reason: "Cobrança sem assinatura recorrente",
    };
  }

  /* =====================================================
     CONSULTAR ASSINATURA NO ASAAS
  ===================================================== */

  const subscription = await asaasGet<AsaasSubscription>(
    `/subscriptions/${encodeURIComponent(
      payment.subscription,
    )}`,
  );

  if (
    subscription.id !== payment.subscription ||
    subscription.customer !== payment.customer ||
    subscription.cycle !== "MONTHLY" ||
    !moneyEquals(subscription.value, payment.value) ||
    !validDate(payment.dueDate)
  ) {
    throw new Error(
      "Pagamento e assinatura Asaas incompatíveis",
    );
  }

  /* =====================================================
     IDENTIFICAR STATUS LOCAL
  ===================================================== */

  const deletion = classifyAsaasDeletion(payment);
  if (deletion === 'REVIEW' || (options && deletion !== 'DELETED_UNPAID')) {
    return {handled:true,processed:false,reason:'Exclusao nao comprovada ou contraditoria'};
  }
  const localStatus = deletion === 'DELETED_UNPAID' ? 'CANCELED' : paymentStatus(payment.status);

  if (!localStatus) {
    return {
      handled: true,
      processed: false,
      reason: `Status ${payment.status} requer análise específica`,
    };
  }

  const paidAt =
    localStatus === "PAID"
      ? (
          payment.paymentDate ??
          payment.clientPaymentDate ??
          payment.confirmedDate ??
          null
        )
      : null;

  // Uma alteração do vencimento no Sandbox não deve mudar
  // a competência original da mensalidade no banco Serviu.
  // O índice por assinatura/mês protege essa competência.
  const billingDueDate = validDate(payment.originalDueDate)
    ? payment.originalDueDate
    : payment.dueDate;

  const gatewaySnapshot = {
    id: payment.id,
    subscription: payment.subscription,
    checkoutSession: payment.checkoutSession ?? null,
    customer: payment.customer,
    status: payment.status,
    deleted: payment.deleted === true || payment.status === "DELETED",
    value: payment.value,
    dueDate: payment.dueDate,
    originalDueDate: payment.originalDueDate ?? null,
    paymentDate: payment.paymentDate ?? null,
    confirmedDate: payment.confirmedDate ?? null,
  };

  /* =====================================================
     INICIAR TRANSAÇÃO POSTGRESQL
  ===================================================== */

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /* =====================================================
       PROTEGER CONTRA EVENTOS DUPLICADOS
    ===================================================== */

    if (eventId) {
      const storedEvent = await client.query<{
        processed_at: Date | null;
      }>(
        `
        SELECT processed_at
        FROM asaas_webhook_events
        WHERE event_id = $1
        FOR UPDATE
        `,
        [eventId],
      );

      if (!storedEvent.rows[0]) {
        throw new Error(
          "Evento não registrado na caixa de entrada",
        );
      }

      if (storedEvent.rows[0].processed_at) {
        await client.query("COMMIT");

        return {
          handled: true,
          processed: true,
          duplicate: true,
        };
      }
    }

    /* =====================================================
       LOCALIZAR ASSINATURA LOCAL
    ===================================================== */

    const linked = await client.query<LinkedSubscription>(
      `
      SELECT
        s.id,
        s.owner_user_id,
        c.restaurant_id AS restaurant_id,
        s.monthly_price::float AS monthly_price,
        c.asaas_checkout_id

      FROM subscriptions s

      JOIN asaas_checkout_sessions c
        ON c.subscription_id = s.id
       AND c.asaas_subscription_id =
           s.asaas_subscription_id
       AND c.owner_user_id = s.owner_user_id

      -- O checkout é a referência técnica da contratação.
      -- A assinatura pertence ao dono, não a s.restaurant_id.
      JOIN restaurants checkout_r
        ON checkout_r.id = c.restaurant_id
       AND checkout_r.owner_user_id = s.owner_user_id

      WHERE s.asaas_subscription_id = $1
        AND c.asaas_customer_id = $2
        AND c.status = 'PAID'
        AND c.asaas_checkout_id IS NOT NULL

      FOR UPDATE OF s, c
      `,
      [
        subscription.id,
        payment.customer,
      ],
    );

    // Apenas um checkout pago pode identificar esta assinatura.
    // Não escolher arbitrariamente a primeira linha em caso de ambiguidade.
    if (linked.rows.length !== 1) {
      await client.query("COMMIT");

      return {
        handled: true,
        processed: false,
        reason:
          "Assinatura sem vínculo único com checkout pago",
      };
    }

    const local = linked.rows[0]!;
    if(!await legacyPaymentAllowedLocked(client,local.owner_user_id,payment.id)){
      await client.query("COMMIT");
      return {handled:true,processed:false,reason:"Pagamento protegido pela troca de metodo"};
    }

    /* =====================================================
       VALIDAR VALOR E CHECKOUT
    ===================================================== */

    if (
      !moneyEquals(local.monthly_price, payment.value) ||
      (
        payment.checkoutSession &&
        payment.checkoutSession !== local.asaas_checkout_id
      )
    ) {
      throw new Error(
        "Cobrança não corresponde à assinatura local",
      );
    }

    // A confirmed remote deletion must release ONLY that existing unpaid
    // local charge. Do not create a canceled record, touch a paid charge,
    // change the subscription's due date or call the gateway to delete.
    if (deletion === 'DELETED_UNPAID') {
      const deleted = await client.query<{id:string}>(`
        UPDATE payments SET status='CANCELED', gateway_status='DELETED',
          gateway_response=COALESCE(gateway_response,'{}'::jsonb) || $6::jsonb,
          gateway_updated_at=NOW(), updated_at=NOW()
        WHERE subscription_id=$1 AND owner_user_id=$2 AND gateway_payment_id=$3
          AND gateway_provider='ASAAS' AND due_date=$4::date AND amount=$5::numeric
          AND paid_at IS NULL AND status IN ('PENDING','OVERDUE')
          AND gateway_status IN ('PENDING','OVERDUE','DELETED')
          AND ($7::uuid IS NULL OR id=$7::uuid)
        RETURNING id`, [local.id,local.owner_user_id,payment.id,billingDueDate,
          payment.value,JSON.stringify(gatewaySnapshot),options?.onlyDeletedLocalId ?? null]);
      const existing = deleted.rows[0] ?? (await client.query<{id:string}>(`
        SELECT id FROM payments WHERE subscription_id=$1 AND owner_user_id=$2
          AND gateway_payment_id=$3 AND gateway_provider='ASAAS' AND due_date=$4::date
          AND amount=$5::numeric AND paid_at IS NULL AND status='CANCELED'
          AND gateway_status='DELETED' AND gateway_response->>'deleted'='true'
          AND ($6::uuid IS NULL OR id=$6::uuid)
        FOR UPDATE`,[local.id,local.owner_user_id,payment.id,billingDueDate,payment.value,
          options?.onlyDeletedLocalId ?? null])).rows[0];
      if (!existing) {
        await client.query('ROLLBACK');
        return {handled:true,processed:false,reason:'Exclusao sem cobranca local nao paga compativel'};
      }
      if(eventId) await client.query(
        'UPDATE asaas_webhook_events SET processed_at=NOW() WHERE event_id=$1 AND processed_at IS NULL',
        [eventId]);
      await client.query('COMMIT');
      return {handled:true,processed:true,paymentId:existing.id,status:'CANCELED'};
    }

    /* =====================================================
       CONFLITO DE COMPETÊNCIA: FATURA ASAAS DIFERENTE

       Dois IDs de cobrança diferentes não podem ocupar
       a mesma competência não cancelada no Serviu.
       Não substituir uma mensalidade paga por uma nova
       cobrança PENDING. Preservamos o evento na inbox
       para auditoria/recuperação e devolvemos 200 ao Asaas
       por meio do controller (processed=false).
    ===================================================== */

    const competingPayment = await client.query<{
      gateway_payment_id: string | null;
      status: string;
    }>(
      `
      SELECT gateway_payment_id, status
      FROM payments
      WHERE subscription_id = $1
        AND EXTRACT(YEAR FROM due_date) = EXTRACT(YEAR FROM $2::date)
        AND EXTRACT(MONTH FROM due_date) = EXTRACT(MONTH FROM $2::date)
        AND status <> 'CANCELED'
        AND gateway_payment_id IS DISTINCT FROM $3
      FOR UPDATE
      LIMIT 1
      `,
      [local.id, billingDueDate, payment.id],
    );

    if (competingPayment.rows.length > 0) {
      const existing = competingPayment.rows[0]!;
      console.warn('[ASAAS RECURRING] Competência ocupada por outra cobrança; revisão necessária', {
        subscriptionId: local.id,
        incomingPaymentId: payment.id,
        incomingStatus: payment.status,
        dueDate: billingDueDate,
        existingPaymentId: existing.gateway_payment_id,
        existingStatus: existing.status,
      });
      await client.query('COMMIT');
      return {
        handled: true,
        processed: false,
        reason: 'Competência mensal já ocupada por outra cobrança; revisão necessária',
      };
    }

    /* =====================================================
       CRIAR OU ATUALIZAR COBRANÇA LOCAL
    ===================================================== */

    // Protege a transação contra uma inserção concorrente
    // na mesma competência, sem transformar 23505 em HTTP 400.
    await client.query('SAVEPOINT recurring_payment_write');
    let result;
    try {
      result = await client.query<{ id: string }>(
      `
      INSERT INTO payments (
        owner_user_id,
        restaurant_id,
        subscription_id,
        amount,
        due_date,
        status,
        paid_at,
        gateway_provider,
        gateway_payment_id,
        gateway_status,
        gateway_response,
        gateway_invoice_url,
        gateway_created_at,
        gateway_updated_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        $5::date,
        $6,
        $7::timestamptz,
        'ASAAS',
        $8,
        $9,
        $10::jsonb,
        $11,
        NOW(),
        NOW()
      )

      ON CONFLICT (gateway_payment_id)
        WHERE gateway_payment_id IS NOT NULL

      DO UPDATE SET
        status = EXCLUDED.status,
        amount = EXCLUDED.amount,
        -- Nunca migrar a competência de uma cobrança já registrada:
        -- atrasos simulados podem mover dueDate para outro mês.
        -- O vencimento efetivo permanece auditado em gateway_response.
        due_date = payments.due_date,
        paid_at = EXCLUDED.paid_at,
        gateway_status = EXCLUDED.gateway_status,
        gateway_response = EXCLUDED.gateway_response,
        gateway_invoice_url = EXCLUDED.gateway_invoice_url,
        gateway_updated_at = NOW(),
        updated_at = NOW()

      WHERE payments.subscription_id =
        EXCLUDED.subscription_id

      RETURNING id
      `,
      [
        local.owner_user_id,
        local.restaurant_id,
        local.id,
        payment.value,
        billingDueDate,
        localStatus,
        paidAt,
        payment.id,
        payment.status,
        JSON.stringify(gatewaySnapshot),
        payment.invoiceUrl ?? null,
      ],
    );

    } catch (error) {
      const pgError = error as { code?: string; constraint?: string };
      if (
        pgError.code !== '23505' ||
        pgError.constraint !== 'unique_active_payment_by_subscription_month'
      ) {
        throw error;
      }

      await client.query('ROLLBACK TO SAVEPOINT recurring_payment_write');
      console.warn('[ASAAS RECURRING] Conflito concorrente de competência; revisão necessária', {
        subscriptionId: local.id,
        incomingPaymentId: payment.id,
        dueDate: billingDueDate,
      });
      await client.query('COMMIT');
      return {
        handled: true,
        processed: false,
        reason: 'Competência mensal ocupada durante sincronização; revisão necessária',
      };
    }
    await client.query('RELEASE SAVEPOINT recurring_payment_write');

    const localPayment = result.rows[0];

    if (!localPayment) {
      throw new Error(
        "Cobrança já vinculada a outra assinatura",
      );
    }

    /* =====================================================
       MARCAR WEBHOOK COMO PROCESSADO
    ===================================================== */

    if (eventId) {
      await client.query(
        `
        UPDATE asaas_webhook_events
        SET processed_at = NOW()
        WHERE event_id = $1
          AND processed_at IS NULL
        `,
        [eventId],
      );
    }

    await client.query("COMMIT");

    return {
      handled: true,
      processed: true,
      paymentId: localPayment.id,
      status: localStatus,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
