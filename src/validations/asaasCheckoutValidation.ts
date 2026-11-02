
import { z } from "zod";

export const createAsaasCheckoutBodySchema = z
  .object({
    restaurant_id: z
      .string()
      .uuid("ID do restaurante inválido"),

    plan_id: z
      .string()
      .uuid("ID do plano inválido"),
  })
  .strict();
