import { z } from "zod";

const availableWeekdaysSchema = z
  .array(
    z.coerce
      .number()
      .int("Dia da semana inválido")
      .min(0, "Dia da semana inválido")
      .max(6, "Dia da semana inválido"),
  )
  .min(1, "Selecione pelo menos um dia da semana")
  .max(7, "Selecione no máximo 7 dias")
  .refine(
    (days) => new Set(days).size === days.length,
    {
      message: "Os dias da semana não podem se repetir",
    },
  );

export const createBannerBodySchema = z
  .object({
    restaurant_id: z
      .string()
      .uuid("ID do restaurante inválido"),

    image_url: z
      .string()
      .trim()
      .url("URL da imagem inválida")
      .max(
        500,
        "URL da imagem deve ter no máximo 500 caracteres",
      ),

    mobile_image_url: z
      .string()
      .trim()
      .url("URL da imagem mobile inválida")
      .max(
        500,
        "URL da imagem mobile deve ter no máximo 500 caracteres",
      )
      .optional()
      .nullable(),

    available_weekdays:
      availableWeekdaysSchema.optional(),

    desktop_is_active: z
      .boolean()
      .optional(),

    mobile_is_active: z
      .boolean()
      .optional(),
  })
  .strict();

export const updateBannerBodySchema = z
  .object({
    image_url: z
      .string()
      .trim()
      .url("URL da imagem inválida")
      .max(
        500,
        "URL da imagem deve ter no máximo 500 caracteres",
      )
      .optional(),

    mobile_image_url: z
      .string()
      .trim()
      .url("URL da imagem mobile inválida")
      .max(
        500,
        "URL da imagem mobile deve ter no máximo 500 caracteres",
      )
      .optional()
      .nullable(),

    available_weekdays:
      availableWeekdaysSchema.optional(),

    desktop_is_active: z
      .boolean()
      .optional(),

    mobile_is_active: z
      .boolean()
      .optional(),
  })
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    {
      message:
        "Informe pelo menos um campo para atualizar",
    },
  );
