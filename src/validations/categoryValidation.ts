import { z } from "zod";

const availableWeekdaysSchema = z
  .array(
    z.coerce
      .number()
      .int("Dia da semana inválido")
      .min(0, "Dia da semana inválido")
      .max(6, "Dia da semana inválido"),
  )
  .min(
    1,
    "Selecione pelo menos um dia da semana",
  )
  .max(
    7,
    "Selecione no máximo 7 dias",
  )
  .refine(
    (days) =>
      new Set(days).size === days.length,
    {
      message:
        "Os dias da semana não podem se repetir",
    },
  );


export const createCategoryBodySchema = z
  .object({
    restaurant_id: z
      .string()
      .uuid(
        "ID do restaurante inválido",
      ),

    name: z
      .string()
      .trim()
      .min(
        2,
        "Nome da categoria deve ter no mínimo 2 caracteres",
      )
      .max(
        80,
        "Nome da categoria deve ter no máximo 80 caracteres",
      ),

    emoji: z
      .string()
      .trim()
      .max(
        10,
        "Emoji deve ter no máximo 10 caracteres",
      )
      .optional()
      .nullable(),

    sort_order: z.coerce
      .number()
      .int(
        "Ordem deve ser um número inteiro",
      )
      .min(
        0,
        "Ordem não pode ser negativa",
      )
      .optional(),

    available_weekdays:
      availableWeekdaysSchema.optional(),
  })
  .strict();


export const updateCategoryBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(
        2,
        "Nome da categoria deve ter no mínimo 2 caracteres",
      )
      .max(
        80,
        "Nome da categoria deve ter no máximo 80 caracteres",
      )
      .optional(),

    emoji: z
      .string()
      .trim()
      .max(
        10,
        "Emoji deve ter no máximo 10 caracteres",
      )
      .optional()
      .nullable(),

    sort_order: z.coerce
      .number()
      .int(
        "Ordem deve ser um número inteiro",
      )
      .min(
        0,
        "Ordem não pode ser negativa",
      )
      .optional(),

    available_weekdays:
      availableWeekdaysSchema.optional(),
  })
  .strict()
  .refine(
    (data) =>
      Object.keys(data).length > 0,
    {
      message:
        "Informe pelo menos um campo para atualizar",
    },
  );