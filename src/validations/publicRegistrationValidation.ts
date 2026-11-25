
import { z } from "zod";
import { isValidCpf, normalizeCpf } from "../utils/cpf.js";

const emailSchema = z
  .string()
  .trim()
  .email("Informe um e-mail válido")
  .max(254, "E-mail muito longo");

export const publicRegisterBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "O nome deve ter pelo menos 2 caracteres")
    .max(120, "O nome deve ter no máximo 120 caracteres"),

  email: emailSchema,

  cpf: z.string().refine(isValidCpf, "Informe um CPF válido").transform(normalizeCpf),

  whatsapp: z
    .string()
    .refine(
      (value) => {
        const digits = value.replace(/\D/g, "");
        return digits.length >= 10 && digits.length <= 15;
      },
      "Informe um WhatsApp válido",
    ),

  password: z
    .string()
    .min(8, "A senha deve ter pelo menos 8 caracteres")
    .max(72, "A senha deve ter no máximo 72 caracteres"),
});

export const publicVerifyEmailBodySchema = z.object({
  email: emailSchema,

  code: z
    .string()
    .regex(
      /^\d{6}$/,
      "O código deve conter exatamente 6 números",
    ),
});

export const publicResendCodeBodySchema = z.object({
  email: emailSchema,
});
