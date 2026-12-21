import type { Request, Response, NextFunction } from "express";
import { pool } from "../database/database.js";
import { AppError } from "../utils/AppError.js";
import { pixEntitlementProof, PIX_IDENTIFIED, pixEntitlementEnabled } from "../services/asaas/asaasPixMonthlyAccessPolicy.js";

/**
 * Limites do plano aplicados no servidor. O MASTER não sofre restrições.
 * Produtos/categorias: limites por restaurante. Restaurantes: por proprietário.
 * O primeiro restaurante básico é permitido antes da primeira assinatura.
 * Este guard não substitui o controle de acesso por pagamento existente.
 */
type Resource = "restaurant" | "category" | "product";

export function requirePlanCreationLimit(resource: Resource) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (req.user?.role === "MASTER") return next();
      if (!req.user?.id || req.user.role !== "RESTAURANT_OWNER") {
        return next(new AppError("Acesso não autorizado", 403));
      }
      const ownerId = req.user.id;
      const plan = await pool.query<{
        plan_name: string;
        max_restaurants: number | null;
        max_products: number | null;
        max_categories: number | null;
      }>(`
        SELECT s.plan_name, p.max_restaurants, p.max_products, p.max_categories
        FROM subscriptions s
        JOIN plans p ON LOWER(TRIM(p.name)) = LOWER(TRIM(s.plan_name))
        WHERE s.owner_user_id = $1 AND s.status = 'ACTIVE'
          AND (NOT (${PIX_IDENTIFIED}) OR ($2::boolean AND ${pixEntitlementProof()}))
        ORDER BY s.created_at DESC LIMIT 1
      `, [ownerId, pixEntitlementEnabled()]);

      if (resource === "restaurant") {
        const count = await pool.query<{ total: string }>(
          "SELECT COUNT(*)::text AS total FROM restaurants WHERE owner_user_id = $1 AND status IS DISTINCT FROM 'INACTIVE'", [ownerId]);
        const total = Number(count.rows[0]?.total ?? 0);
        if (!plan.rows[0]) {
          if (total >= 1) return next(new AppError(
            "Para cadastrar outro restaurante, contrate um plano na aba Assinatura.", 403));
          return next();
        }
        const cap = plan.rows[0].max_restaurants;
        if (cap != null && total >= cap) return next(new AppError(
          `Seu plano permite até ${cap} restaurante(s). Você atingiu o limite do plano.`, 403));
        return next();
      }

      // A rota protegida pelo pagamento já executou requirePaidOwnerAccess.
      if (!plan.rows[0]) return next(new AppError(
        "É necessário contratar um plano e concluir o pagamento para acessar esta área.", 403));

      const restaurantId = req.body?.restaurant_id;
      if (typeof restaurantId !== "string" || !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(restaurantId)) {
        return next(new AppError("Informe um restaurante válido.", 400));
      }
      const cap = resource === "product"
        ? plan.rows[0].max_products : plan.rows[0].max_categories;
      if (cap == null) return next();

      const table = resource === "product" ? "products" : "categories";
      const count = await pool.query<{ total: string }>(`
        SELECT COUNT(*)::text AS total FROM ${table} item
        JOIN restaurants r ON r.id = item.restaurant_id
        WHERE item.restaurant_id = $1 AND r.owner_user_id = $2
      `, [restaurantId, ownerId]);
      if (Number(count.rows[0]?.total ?? 0) >= cap) {
        const label = resource === "product" ? "produtos" : "categorias";
        return next(new AppError(
          `Você atingiu o limite do plano: até ${cap} ${label} por restaurante. Consulte a aba Assinatura.`, 403));
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
