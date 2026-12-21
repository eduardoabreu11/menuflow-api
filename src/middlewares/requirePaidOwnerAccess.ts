import type { Request, Response, NextFunction } from "express";
import { pool } from "../database/database.js";
import { AppError } from "../utils/AppError.js";
import { pixEntitlementProof, pixEntitlementEnabled } from "../services/asaas/asaasPixMonthlyAccessPolicy.js";

/**
 * O cadastro e a criacao basica do restaurante permanecem disponiveis sem plano.
 * Funcionalidades do cardapio exigem assinatura ativa oriunda de checkout pago.
 * O MASTER continua autorizado a administrar o sistema.
 */
export async function requirePaidOwnerAccess(req: Request, _res: Response, next: NextFunction) {
  try {
    if (req.user?.role === "MASTER") return next();
    const ownerId = req.user?.id;
    if (!ownerId || req.user?.role !== "RESTAURANT_OWNER") {
      return next(new AppError("Acesso nao autorizado", 403));
    }
    const result = await pool.query(`
      SELECT 1
      FROM subscriptions s
      WHERE s.owner_user_id = $1
        AND s.status = 'ACTIVE'
        AND ((s.asaas_subscription_id IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM asaas_checkout_sessions c
            WHERE c.owner_user_id = s.owner_user_id
              AND c.subscription_id = s.id
              AND c.asaas_subscription_id = s.asaas_subscription_id
              AND c.status = 'PAID'
          )
          OR EXISTS (
            SELECT 1 FROM payments p
            WHERE p.subscription_id = s.id
              AND p.owner_user_id = s.owner_user_id
              AND p.status = 'PAID'
          )
        )) OR ($2::boolean AND ${pixEntitlementProof()} AND EXISTS (SELECT 1 FROM restaurants r WHERE r.owner_user_id=s.owner_user_id AND r.status='ACTIVE' AND r.billing_blocked_at IS NULL AND r.admin_blocked_at IS NULL)))
        AND EXISTS (
          SELECT 1 FROM restaurants r
          WHERE r.owner_user_id = $1
            AND r.status = 'ACTIVE'
            AND r.billing_blocked_at IS NULL
            AND r.admin_blocked_at IS NULL
        )
      LIMIT 1
    `, [ownerId, pixEntitlementEnabled()]);
    if (result.rowCount === 0) {
      return next(new AppError("Assinatura pendente. Conclua o pagamento para usar esta funcionalidade.", 403));
    }
    return next();
  } catch (error) {
    return next(error);
  }
}
