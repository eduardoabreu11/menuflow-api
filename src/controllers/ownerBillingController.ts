
import type { Request, Response } from "express";

import { pool } from "../database/database.js";
import { AppError } from "../utils/AppError.js";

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
      p.paid_at

    FROM payments p

    INNER JOIN subscriptions s
      ON s.id = p.subscription_id

    INNER JOIN restaurants r
      ON r.id = s.restaurant_id
     AND r.owner_user_id = s.owner_user_id

    WHERE s.owner_user_id = $1
      AND p.owner_user_id = $1
      AND p.gateway_provider = 'ASAAS'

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

    payment_url:
      payment.gateway_invoice_url ??
      payment.gateway_payment_url ??
      null,
  }));

  return res.status(200).json({
    total: payments.length,
    payments,
  });
}
