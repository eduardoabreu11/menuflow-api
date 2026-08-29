import { z } from "zod";

const emailSchema = z
  .string()
  .trim()
  .email("E-mail inválido")
  .max(255, "E-mail deve ter no máximo 255 caracteres")
  .transform((email) => email.toLowerCase());

const passwordSchema = z
  .string()
  .min(6, "Senha deve ter no mínimo 6 caracteres")
  .max(100, "Senha deve ter no máximo 100 caracteres");

const verificationCodeSchema = z
  .string()
  .trim()
  .regex(
    /^\d{6}$/,
    "O código de verificação deve possuir 6 números",
  );

export const updateMeBodySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(3, "Nome deve ter no mínimo 3 caracteres")
      .max(100, "Nome deve ter no máximo 100 caracteres"),
  })
  .strict();

export const changePasswordBodySchema = z
  .object({
    current_password: z
      .string()
      .min(1, "Senha atual é obrigatória")
      .max(100, "Senha atual muito grande"),

    new_password: passwordSchema,

    confirm_password: z.string(),
  })
  .strict()
  .refine(
    (data) =>
      data.new_password === data.confirm_password,
    {
      message: "As novas senhas não coincidem",
      path: ["confirm_password"],
    },
  );

export const confirmEmailVerificationBodySchema = z
  .object({
    code: verificationCodeSchema,
  })
  .strict();

export const requestEmailChangeBodySchema = z
  .object({
    new_email: emailSchema,

    current_password: z
      .string()
      .min(1, "Senha atual é obrigatória")
      .max(100, "Senha atual muito grande"),
  })
  .strict();

export const confirmEmailChangeBodySchema = z
  .object({
    new_email: emailSchema,
    code: verificationCodeSchema,
  })
  .strict();

export const forgotPasswordBodySchema = z
  .object({
    email: emailSchema,
  })
  .strict();

export const resetPasswordBodySchema = z
  .object({
    email: emailSchema,

    code: verificationCodeSchema,

    new_password: passwordSchema,

    confirm_password: z.string(),
  })
  .strict()
  .refine(
    (data) =>
      data.new_password === data.confirm_password,
    {
      message: "As novas senhas não coincidem",
      path: ["confirm_password"],
    },
  );