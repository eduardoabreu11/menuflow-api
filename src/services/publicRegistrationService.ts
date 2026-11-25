import bcrypt from "bcrypt";
import { timingSafeEqual } from "node:crypto";
import { pool } from "../database/database.js";

import {
  createPendingPublicUser,
  findUserByEmail,
} from "../repositories/userRepository.js";

import {
  sendVerificationCode,
  hashVerificationCode,
} from "./accountService.js";

import { sendEmailService } from "./emailService.js";
import { AppError } from "../utils/AppError.js";
import { isValidCpf, normalizeCpf } from "../utils/cpf.js";

type RegistrationInput = {
  name: string;
  email: string;
  cpf: string;
  whatsapp: string;
  password: string;
};

type VerifyRegistrationInput = {
  email: string;
  code: string;
};

const normalizeEmail = (email: string) => email.trim().toLowerCase();

function isPendingPublicRegistration(user: any): boolean {
  return (
    user?.registration_source === "PUBLIC" &&
    user?.is_active === false &&
    user?.email_verified === false &&
    user?.registration_expires_at != null &&
    new Date(user.registration_expires_at).getTime() > Date.now()
  );
}

async function sendRegistrationCode(userId: string, email: string) {
  await sendVerificationCode({
    userId,
    email,
    purpose: "EMAIL_VERIFICATION",
    subject: "Confirme seu cadastro no Serviu",
    title: "Confirme seu e-mail",
    description:
      "Digite este código na página de cadastro do Serviu para ativar sua conta.",
  });
}

export async function registerPublicUser(data: RegistrationInput) {
  const name = data.name?.trim();
  const email = normalizeEmail(data.email ?? "");
  const cpf = normalizeCpf(data.cpf ?? "");
  const whatsapp = data.whatsapp?.replace(/\D/g, "") ?? "";
  const password = data.password ?? "";

  if (!name || name.length < 2 || name.length > 120) {
    throw new AppError("Informe um nome válido", 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new AppError("Informe um e-mail válido", 400);
  }
  if (!isValidCpf(cpf)) {
    throw new AppError("Informe um CPF válido", 400);
  }
  if (whatsapp.length < 10 || whatsapp.length > 15) {
    throw new AppError("Informe um WhatsApp válido", 400);
  }
  if (password.length < 8 || password.length > 72) {
    throw new AppError("A senha deve ter entre 8 e 72 caracteres", 400);
  }

  const existing = await findUserByEmail(email);
  if (existing) {
    // Não substituímos credenciais nem dados de um cadastro existente.
    // Um cadastro pendente pode pedir um novo código pela rota de reenvio.
    if (isPendingPublicRegistration(existing)) {
      throw new AppError(
        "Cadastro pendente. Confirme o código recebido ou solicite um novo código.",
        409,
      );
    }
    throw new AppError("Este e-mail já está cadastrado", 409);
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  let user: { id: string; email: string };
  try {
    user = await createPendingPublicUser({
      name,
      email,
      cpf,
      whatsapp,
      password: hashedPassword,
    });
  } catch (error: any) {
    if (error?.code === "23505") {
      if (error?.constraint === "users_cpf_unique_idx") {
        throw new AppError("Este CPF já está cadastrado", 409);
      }
      throw new AppError("E-mail ou CPF já cadastrado", 409);
    }
    throw error;
  }

  // Se o provedor falhar, o cadastro permanece pendente e pode usar o reenvio.
  await sendRegistrationCode(user.id, user.email);

  return {
    message: "Cadastro iniciado. Confira seu e-mail para obter o código.",
    email: user.email,
  };
}

export async function resendPublicRegistrationCode(emailInput: string) {
  const email = normalizeEmail(emailInput ?? "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError("Informe um e-mail válido", 400);
  }

  const user = await findUserByEmail(email);
  if (isPendingPublicRegistration(user)) {
    await sendRegistrationCode(user.id, email);
  }

  return {
    message: "Se houver um cadastro pendente válido, enviaremos um novo código.",
  };
}

export async function verifyPublicRegistration(data: VerifyRegistrationInput) {
  const email = normalizeEmail(data.email ?? "");
  const code = data.code?.trim() ?? "";
  if (!/^[0-9]{6}$/.test(code)) {
    throw new AppError("Informe o código de 6 dígitos", 400);
  }

  const user = await findUserByEmail(email);
  if (!isPendingPublicRegistration(user)) {
    throw new AppError("Cadastro pendente não encontrado ou expirado", 400);
  }

  // A verificação, o consumo do código e a ativação ocorrem na mesma transação.
  const client = await pool.connect();
  let activated: {
    id: string;
    name: string;
    email: string;
    whatsapp: string | null;
    role: string;
    is_active: boolean;
    email_verified: boolean;
  };

  try {
    await client.query("BEGIN");

    // Bloqueia o usuário para impedir confirmações simultâneas.
    const userResult = await client.query(
      `SELECT id FROM users
       WHERE id = $1
         AND registration_source = 'PUBLIC'
         AND is_active = false
         AND email_verified = false
         AND registration_expires_at > NOW()
       FOR UPDATE`,
      [user.id],
    );

    if (userResult.rowCount !== 1) {
      throw new AppError("Cadastro pendente não encontrado ou expirado", 400);
    }

    const verificationResult = await client.query(
      `SELECT * FROM user_verification_codes
       WHERE user_id = $1
         AND purpose = 'EMAIL_VERIFICATION'
         AND LOWER(TRIM(target_email)) = $2
         AND consumed_at IS NULL
         AND expires_at > NOW()
         AND attempts < max_attempts
       ORDER BY created_at DESC, id DESC
       LIMIT 1
       FOR UPDATE`,
      [user.id, email],
    );

    const verification = verificationResult.rows[0];
    if (!verification) {
      throw new AppError("Código inválido ou expirado", 400);
    }

    const expectedHash = Buffer.from(verification.code_hash, "hex");
    const suppliedHash = Buffer.from(hashVerificationCode(code), "hex");
    const matches =
      expectedHash.length === suppliedHash.length &&
      timingSafeEqual(expectedHash, suppliedHash);

    if (!matches) {
      const attemptsResult = await client.query(
        `UPDATE user_verification_codes
         SET attempts = attempts + 1,
             consumed_at = CASE
               WHEN attempts + 1 >= max_attempts THEN NOW()
               ELSE consumed_at
             END
         WHERE id = $1
         RETURNING attempts, max_attempts`,
        [verification.id],
      );
      await client.query("COMMIT");
      const attempts = attemptsResult.rows[0];
      const remaining = Math.max(
        Number(attempts.max_attempts) - Number(attempts.attempts),
        0,
      );
      throw new AppError(
        remaining === 0
          ? "Código inválido. Limite de tentativas atingido."
          : `Código inválido. Restam ${remaining} tentativa(s).`,
        400,
      );
    }

    const activationResult = await client.query(
      `UPDATE users
       SET email_verified = true,
           email_verified_at = NOW(),
           is_active = true,
           registration_expires_at = NULL,
           updated_at = NOW()
       WHERE id = $1
         AND registration_source = 'PUBLIC'
         AND email_verified = false
         AND is_active = false
         AND registration_expires_at > NOW()
       RETURNING id, name, email, whatsapp, role, is_active, email_verified`,
      [user.id],
    );

    if (activationResult.rowCount !== 1) {
      throw new AppError("Não foi possível ativar o cadastro", 409);
    }

    await client.query(
      `UPDATE user_verification_codes
       SET consumed_at = NOW()
       WHERE user_id = $1 AND purpose = 'EMAIL_VERIFICATION'
         AND consumed_at IS NULL`,
      [user.id],
    );

    activated = activationResult.rows[0];
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const loginUrl = process.env.FRONTEND_LOGIN_URL;
  try {
    await sendEmailService({
      to: email,
      subject: "Bem-vindo ao Serviu!",
      message:
        `Olá, ${activated.name}! Sua conta Serviu foi ativada com sucesso.` +
        (loginUrl ? `\nAcesse: ${loginUrl}` : "\nAcesse o Serviu para entrar na sua conta.") +
        "\nUse o e-mail e a senha que você definiu no cadastro.",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#111827">
          <h2>Bem-vindo ao Serviu!</h2>
          <p>Sua conta foi ativada com sucesso.</p>
          <p>Entre usando seu e-mail e a senha definida no cadastro.</p>
          ${loginUrl ? `<p><a href="${loginUrl}">Entrar no Serviu</a></p>` : ""}
        </div>
      `,
    });
  } catch (error) {
    // O cadastro já está ativo: falha no e-mail de boas-vindas não desfaz a ativação.
    console.error("Falha ao enviar boas-vindas do Serviu:", error);
  }

  return {
    message: "E-mail confirmado! Sua conta está ativa.",
    user: activated,
  };
}
