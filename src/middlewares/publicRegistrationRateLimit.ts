
import { rateLimit } from "express-rate-limit";

export const publicRegisterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    message:
      "Muitas tentativas de cadastro. Tente novamente mais tarde.",
  },
});

export const publicVerifyEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    message:
      "Muitas tentativas de confirmação. Aguarde alguns minutos.",
  },
});

export const publicResendCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    message:
      "Muitas solicitações de código. Aguarde alguns minutos.",
  },
});
