
import type { Request, Response } from "express";

import {
  createAsaasSubscriptionCheckoutService,
} from "../services/asaas/asaasCheckoutService.js";

import { AppError } from "../utils/AppError.js";

/* =========================================================
   CRIAR CHECKOUT ASAAS
   POST /billing/checkout
   ========================================================= */

export async function createAsaasCheckoutController(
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

  const { restaurant_id, plan_id } = req.body;

  const result =
    await createAsaasSubscriptionCheckoutService({
      ownerUserId,
      restaurantId: restaurant_id,
      planId: plan_id,
    });

  return res
    .status(result.reused ? 200 : 201)
    .json(result);
}
