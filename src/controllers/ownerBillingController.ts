import {panelEnabled} from "../services/asaas/asaasPaymentMethodPanel.js";
import type { Request, Response } from "express";

import { pool } from "../database/database.js";
import { OWNER_PAYMENT_VISIBLE_SQL } from "../services/asaas/asaasOwnerBillingHistoryVisibility.js";
import { validateAsaasCheckoutLink } from "../services/asaas/asaasCheckoutLink.js";
import { AppError } from "../utils/AppError.js";
import { cancelPendingOwnerCheckoutService } from "../services/asaas/asaasOwnerCheckoutCancellationService.js";

type OwnerPaymentRow = {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  subscription_id: string;
  amount: string;
  due_date: string;
  status: string;
  gateway_status: string | null;
  gateway_payment_id: string | null;
  gateway_invoice_url: string | null;
  gateway_payment_url: string | null;
  paid_at: Date | null;
  is_pix: boolean;
  is_pix_initial: boolean;
};

export async function listMyBillingPaymentsController(
  req: Request,
  res: Response,
) {
  const ownerUserId = req.user?.id;

  if (!ownerUserId) {
    throw new AppError(
      "Usuário não autenticado",
      401,
    );
  }

  const result = await pool.query<OwnerPaymentRow>(
    `
    SELECT
      p.id,
      r.id AS restaurant_id,
      r.name AS restaurant_name,
      s.id AS subscription_id,
      p.amount,
      p.due_date,
      p.status,
      p.gateway_status,
      p.gateway_payment_id,
      p.gateway_invoice_url,
      p.gateway_payment_url,
      p.paid_at,
      COALESCE(p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1', false) AS is_pix,
      COALESCE(p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1' AND p.gateway_response ? 'initialPlanId', false) AS is_pix_initial

    FROM payments p

    INNER JOIN subscriptions s
      ON s.id = p.subscription_id

    INNER JOIN restaurants r
      ON r.id = s.restaurant_id
     AND r.owner_user_id = s.owner_user_id

    WHERE s.owner_user_id = $1
      AND p.owner_user_id = $1
      AND p.gateway_provider = 'ASAAS'
      AND ${OWNER_PAYMENT_VISIBLE_SQL}

    ORDER BY
      p.due_date DESC,
      p.id DESC

    LIMIT 100
    `,
    [ownerUserId],
  );

  const payments = result.rows.map((payment) => ({
    id: payment.id,
    restaurant_id: payment.restaurant_id,
    restaurant_name: payment.restaurant_name,
    subscription_id: payment.subscription_id,
    amount: payment.amount,
    due_date: payment.due_date,
    status: payment.status,
    gateway_status: payment.gateway_status,
    paid_at: payment.paid_at,
    is_pix: payment.is_pix,
    is_pix_initial: payment.is_pix_initial,

    payment_url:
      payment.gateway_invoice_url ??
      payment.gateway_payment_url ??
      null,
  }));

  // A contratação inicial do checkout não é uma mensalidade da tabela payments.
  // Só exibimos a confirmação após o evento CHECKOUT_PAID ter sido processado.
  // Nenhum registro financeiro é criado ou alterado por esta consulta.
  type CheckoutHistoryRow = {
    id: string;
    restaurant_id: string;
    restaurant_name: string;
    subscription_id: string;
    amount: string;
    paid_at: Date;
  };

  const checkoutResult = await pool.query<CheckoutHistoryRow>(
    `
    SELECT
      c.id,
      r.id AS restaurant_id,
      r.name AS restaurant_name,
      s.id AS subscription_id,
      c.amount,
      MIN(e.processed_at) AS paid_at
    FROM asaas_checkout_sessions c
    JOIN subscriptions s
      ON s.id = c.subscription_id
     AND s.owner_user_id = c.owner_user_id
    JOIN restaurants r
      ON r.id = c.restaurant_id
     AND r.owner_user_id = c.owner_user_id
    JOIN asaas_webhook_events e
      ON e.event_name = 'CHECKOUT_PAID'
     AND e.processed_at IS NOT NULL
     AND e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
     AND e.payload -> 'checkout' ->> 'externalReference' = c.id::text
    WHERE c.owner_user_id = $1
      AND c.status = 'PAID'
      AND c.asaas_checkout_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM payments p
        JOIN asaas_webhook_events pe
          ON pe.payload -> 'payment' ->> 'id' = p.gateway_payment_id
         AND pe.payload -> 'payment' ->> 'checkoutSession' = c.asaas_checkout_id
        WHERE p.owner_user_id = c.owner_user_id
          AND p.subscription_id = c.subscription_id
          AND p.gateway_provider = 'ASAAS'
          AND (p.status IN ('PAID', 'CONFIRMED', 'RECEIVED')
               OR p.gateway_status IN ('CONFIRMED', 'RECEIVED'))
      )
    GROUP BY c.id, r.id, r.name, s.id, c.amount
    ORDER BY paid_at DESC
    LIMIT 100
    `,
    [ownerUserId],
  );

  const checkoutEntries = checkoutResult.rows.map((checkout) => ({
    id: `checkout:${checkout.id}`,
    entry_type: "CHECKOUT" as const,
    restaurant_id: checkout.restaurant_id,
    restaurant_name: checkout.restaurant_name,
    subscription_id: checkout.subscription_id,
    amount: checkout.amount,
    due_date: checkout.paid_at.toISOString().slice(0, 10),
    status: "PAID",
    gateway_status: "CHECKOUT_PAID",
    paid_at: checkout.paid_at,
    payment_url: null,
  }));

  const allEntries = [
    ...payments.map((payment) => ({ ...payment, entry_type: payment.is_pix ? (payment.is_pix_initial ? "PIX_INITIAL" as const : "PIX_MONTHLY" as const) : "RECURRING" as const })),
    ...checkoutEntries,
  ].sort((a, b) => {
    const dateA = a.paid_at ? new Date(a.paid_at).getTime() : new Date(a.due_date).getTime();
    const dateB = b.paid_at ? new Date(b.paid_at).getTime() : new Date(b.due_date).getTime();
    return dateB - dateA;
  }).slice(0, 100);

  return res.status(200).json({
    total: allEntries.length,
    payments: allEntries,
  });
}


/** Planos ativos visíveis ao proprietário, sem expor endpoints MASTER. */
export async function listOwnerAvailablePlansController(req: Request, res: Response) {
  if (!req.user?.id) throw new AppError("Usuário não autenticado", 401);
  const result = await pool.query(`
    SELECT id, name, description, benefits, monthly_price,
           max_restaurants, max_products, max_categories, max_users
    FROM plans
    WHERE is_active = true AND monthly_price > 0
    ORDER BY monthly_price ASC, name ASC
  `);
  return res.status(200).json(result.rows);
}

/** A assinatura é vinculada ao proprietário, não ao restaurante selecionado. */
export async function getOwnerCurrentSubscriptionController(req: Request, res: Response) {
  const ownerId = req.user?.id;
  if (!ownerId) throw new AppError("Usuário não autenticado", 401);
  const result = await pool.query(`
    SELECT id, status, plan_name, monthly_price, next_billing_date
    FROM subscriptions
    WHERE owner_user_id = $1 AND status <> 'CANCELED'
    ORDER BY created_at DESC LIMIT 1
  `, [ownerId]);
  return res.status(200).json({ subscription: result.rows[0] ?? null });
}

/** Checkout pendente do proprietário: nunca revela sessões de outra conta. */
export async function getOwnerPendingCheckoutController(req: Request, res: Response) {
  const ownerId = req.user?.id;
  if (!ownerId) throw new AppError("Usuário não autenticado", 401);
  const result = await pool.query(`
    SELECT id, plan_id, amount, asaas_checkout_id, checkout_url, expires_at, status
    FROM asaas_checkout_sessions
    WHERE owner_user_id = $1 AND status = 'PENDING'
      AND expires_at > NOW() AND asaas_checkout_id IS NOT NULL
      AND (NOT $2::boolean OR subscription_id IS NULL)
    ORDER BY created_at DESC LIMIT 1
  `, [ownerId, panelEnabled(ownerId)]);
  const c = result.rows[0];
  return res.json({checkout: c ? {
    session_id: c.id, plan_id: c.plan_id, amount: c.amount, expires_at: c.expires_at,
    checkout_url: validateAsaasCheckoutLink(c.checkout_url, c.asaas_checkout_id),
  } : null});
}

/** Propriedade da sessão, validação de estado e cancelamento REMOTO antes do local. */
export async function cancelOwnerPendingCheckoutController(req: Request, res: Response) {
  const ownerId = req.user?.id;
  if (!ownerId) throw new AppError("Usuário não autenticado", 401);
  const result = await cancelPendingOwnerCheckoutService(ownerId);
  return res.json(result);
}
