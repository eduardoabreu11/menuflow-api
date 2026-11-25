
import type { Request, Response } from "express";

import {
  registerPublicUser,
  resendPublicRegistrationCode,
  verifyPublicRegistration,
} from "../services/publicRegistrationService.js";

/* =========================================================
   CADASTRO PÚBLICO
   POST /auth/register
   ========================================================= */

export async function registerPublic(
  req: Request,
  res: Response,
) {
  const result = await registerPublicUser({
    name: req.body.name,
    email: req.body.email,
    cpf: req.body.cpf,
    whatsapp: req.body.whatsapp,
    password: req.body.password,
  });

  return res.status(201).json(result);
}

/* =========================================================
   CONFIRMAR CÓDIGO
   POST /auth/verify-email
   ========================================================= */

export async function verifyPublicEmail(
  req: Request,
  res: Response,
) {
  const result = await verifyPublicRegistration({
    email: req.body.email,
    code: req.body.code,
  });

  return res.status(200).json(result);
}

/* =========================================================
   REENVIAR CÓDIGO
   POST /auth/resend-code
   ========================================================= */

export async function resendPublicCode(
  req: Request,
  res: Response,
) {
  const result = await resendPublicRegistrationCode(
    req.body.email,
  );

  return res.status(200).json(result);
}
