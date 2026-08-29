import type {
  Request,
  Response,
} from "express";

import {
  changeOwnPassword,
  confirmOwnEmailChange,
  confirmOwnEmailVerification,
  requestOwnEmailChange,
  requestOwnEmailVerification,
  requestPasswordReset,
  resetPassword,
} from "../services/accountService.js";

import { AppError } from "../utils/AppError.js";

function getAuthenticatedUserId(
  req: Request,
) {
  if (!req.user) {
    throw new AppError(
      "Usuário não autenticado",
      401,
    );
  }

  return req.user.id;
}

export async function changePasswordController(
  req: Request,
  res: Response,
) {
  const userId =
    getAuthenticatedUserId(req);

  const result =
    await changeOwnPassword(
      userId,
      {
        current_password:
          req.body.current_password,

        new_password:
          req.body.new_password,
      },
    );

  return res.json(result);
}

export async function requestEmailVerificationController(
  req: Request,
  res: Response,
) {
  const userId =
    getAuthenticatedUserId(req);

  const result =
    await requestOwnEmailVerification(
      userId,
    );

  return res.json(result);
}

export async function confirmEmailVerificationController(
  req: Request,
  res: Response,
) {
  const userId =
    getAuthenticatedUserId(req);

  const result =
    await confirmOwnEmailVerification(
      userId,
      req.body.code,
    );

  return res.json(result);
}

export async function requestEmailChangeController(
  req: Request,
  res: Response,
) {
  const userId =
    getAuthenticatedUserId(req);

  const result =
    await requestOwnEmailChange(
      userId,
      {
        new_email:
          req.body.new_email,

        current_password:
          req.body.current_password,
      },
    );

  return res.json(result);
}

export async function confirmEmailChangeController(
  req: Request,
  res: Response,
) {
  const userId =
    getAuthenticatedUserId(req);

  const result =
    await confirmOwnEmailChange(
      userId,
      {
        new_email:
          req.body.new_email,

        code:
          req.body.code,
      },
    );

  return res.json(result);
}

export async function forgotPasswordController(
  req: Request,
  res: Response,
) {
  const result =
    await requestPasswordReset(
      req.body.email,
    );

  return res.json(result);
}

export async function resetPasswordController(
  req: Request,
  res: Response,
) {
  const result =
    await resetPassword({
      email: req.body.email,
      code: req.body.code,

      new_password:
        req.body.new_password,
    });

  return res.json(result);
}