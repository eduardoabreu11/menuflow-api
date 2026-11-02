
import type { Request, Response } from "express";

import { asyncHandler } from "../utils/asyncHandler.js";

import {
  getPaymentByIdService,
  getPaymentsByRestaurantIdService,
  getPaymentsBySubscriptionIdService,
  getPaymentsByOwnerUserIdService,
  listPaymentsService,
} from "../services/paymentService.js";

import {
  paymentIdParamsSchema,
  paymentRestaurantIdParamsSchema,
  paymentSubscriptionIdParamsSchema,
  paymentOwnerUserIdParamsSchema,
} from "../validations/paymentValidation.js";

/* =====================================================
   LISTAR HISTÓRICO DE PAGAMENTOS
===================================================== */

export const listPaymentsController = asyncHandler(
  async (_req: Request, res: Response) => {
    const payments = await listPaymentsService();

    return res.status(200).json(payments);
  },
);

/* =====================================================
   BUSCAR PAGAMENTO POR ID
===================================================== */

export const getPaymentByIdController = asyncHandler(
  async (req: Request, res: Response) => {
    const { id } = paymentIdParamsSchema.parse(
      req.params,
    );

    const payment = await getPaymentByIdService(id);

    return res.status(200).json(payment);
  },
);

/* =====================================================
   HISTÓRICO POR PROPRIETÁRIO
===================================================== */

export const getPaymentsByOwnerUserIdController =
  asyncHandler(
    async (req: Request, res: Response) => {
      const { owner_user_id } =
        paymentOwnerUserIdParamsSchema.parse(
          req.params,
        );

      const payments =
        await getPaymentsByOwnerUserIdService(
          owner_user_id,
        );

      return res.status(200).json(payments);
    },
  );

/* =====================================================
   HISTÓRICO POR RESTAURANTE
===================================================== */

export const getPaymentsByRestaurantIdController =
  asyncHandler(
    async (req: Request, res: Response) => {
      const { restaurant_id } =
        paymentRestaurantIdParamsSchema.parse(
          req.params,
        );

      const payments =
        await getPaymentsByRestaurantIdService(
          restaurant_id,
        );

      return res.status(200).json(payments);
    },
  );

/* =====================================================
   HISTÓRICO POR ASSINATURA
===================================================== */

export const getPaymentsBySubscriptionIdController =
  asyncHandler(
    async (req: Request, res: Response) => {
      const { subscription_id } =
        paymentSubscriptionIdParamsSchema.parse(
          req.params,
        );

      const payments =
        await getPaymentsBySubscriptionIdService(
          subscription_id,
        );

      return res.status(200).json(payments);
    },
  );
