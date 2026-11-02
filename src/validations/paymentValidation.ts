
import { z } from "zod";

/* =====================================================
   HISTÓRICO DE PAGAMENTOS - SOMENTE CONSULTA
===================================================== */

// Buscar pagamento pelo ID
export const paymentIdParamsSchema = z
  .object({
    id: z.string().uuid("ID da fatura inválido"),
  })
  .strict();

// Listar pagamentos de um restaurante
export const paymentRestaurantIdParamsSchema = z
  .object({
    restaurant_id: z
      .string()
      .uuid("ID do restaurante inválido"),
  })
  .strict();

// Listar pagamentos de uma assinatura
export const paymentSubscriptionIdParamsSchema = z
  .object({
    subscription_id: z
      .string()
      .uuid("ID da assinatura inválido"),
  })
  .strict();

// Listar pagamentos de um proprietário
export const paymentOwnerUserIdParamsSchema = z
  .object({
    owner_user_id: z
      .string()
      .uuid("ID do dono inválido"),
  })
  .strict();
