
import bcrypt from "bcrypt";

import {
  createHmac,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

import {
  findUserByEmail,
  findUserById,
  findUserWithPasswordById,
  markUserEmailAsVerified,
  updateUserEmailById,
  updateUserPassword,
} from "../repositories/userRepository.js";

import {
  consumeActiveVerificationCodes,
  consumeVerificationCode,
  countRecentVerificationCodes,
  createVerificationCode,
  findLatestActiveVerificationCode,
  findLatestVerificationCode,
  registerFailedVerificationAttempt,
  type VerificationPurpose,
} from "../repositories/accountVerificationRepository.js";

import { sendEmailService } from "./emailService.js";
import { AppError } from "../utils/AppError.js";

const CODE_EXPIRATION_MINUTES = 10;
const CODE_RESEND_SECONDS = 60;
const CODE_RATE_LIMIT_MINUTES = 15;
const CODE_RATE_LIMIT_MAX = 5;

function getVerificationSecret() {
  const secret =
    process.env.VERIFICATION_CODE_SECRET ||
    process.env.JWT_SECRET;

  if (!secret) {
    throw new Error(
      "VERIFICATION_CODE_SECRET ou JWT_SECRET não configurado",
    );
  }

  return secret;
}

function generateVerificationCode() {
  return String(randomInt(100000, 1000000));
}

export function hashVerificationCode(code: string) {
  return createHmac(
    "sha256",
    getVerificationSecret(),
  )
    .update(code)
    .digest("hex");
}

function codesAreEqual(
  storedHash: string,
  receivedCode: string,
) {
  const receivedHash =
    hashVerificationCode(receivedCode);

  const storedBuffer = Buffer.from(
    storedHash,
    "hex",
  );

  const receivedBuffer = Buffer.from(
    receivedHash,
    "hex",
  );

  if (
    storedBuffer.length !==
    receivedBuffer.length
  ) {
    return false;
  }

  return timingSafeEqual(
    storedBuffer,
    receivedBuffer,
  );
}

function getCodeExpirationDate() {
  return new Date(
    Date.now() +
      CODE_EXPIRATION_MINUTES * 60 * 1000,
  );
}

function getSecondsSince(
  date: string | Date,
) {
  const timestamp = new Date(date).getTime();

  return Math.floor(
    (Date.now() - timestamp) / 1000,
  );
}

/* =========================================================
   GERAR E ENVIAR CÓDIGO DE VERIFICAÇÃO
   ========================================================= */

export async function sendVerificationCode({
  userId,
  email,
  purpose,
  subject,
  title,
  description,
}: {
  userId: string;
  email: string;
  purpose: VerificationPurpose;
  subject: string;
  title: string;
  description: string;
}) {
  const normalizedEmail =
    email.trim().toLowerCase();

  const latest =
    await findLatestVerificationCode({
      userId,
      targetEmail: normalizedEmail,
      purpose,
    });

  if (latest) {
    const elapsedSeconds =
      getSecondsSince(latest.created_at);

    if (elapsedSeconds < CODE_RESEND_SECONDS) {
      const remaining =
        CODE_RESEND_SECONDS -
        elapsedSeconds;

      throw new AppError(
        `Aguarde ${remaining} segundos para solicitar outro código`,
        429,
      );
    }
  }

  const recentCount =
    await countRecentVerificationCodes(
      {
        userId,
        targetEmail: normalizedEmail,
        purpose,
      },
      CODE_RATE_LIMIT_MINUTES,
    );

  if (recentCount >= CODE_RATE_LIMIT_MAX) {
    throw new AppError(
      "Muitas solicitações de código. Aguarde alguns minutos e tente novamente.",
      429,
    );
  }

  await consumeActiveVerificationCodes({
    userId,
    targetEmail: normalizedEmail,
    purpose,
  });

  const code =
    generateVerificationCode();

  const codeHash =
    hashVerificationCode(code);

  const createdCode =
    await createVerificationCode({
      userId,
      targetEmail: normalizedEmail,
      purpose,
      codeHash,
      expiresAt: getCodeExpirationDate(),
    });

  try {
    await sendEmailService({
      to: normalizedEmail,

      subject,

      message:
        `${title}\n\n` +
        `${description}\n\n` +
        `Código: ${code}\n\n` +
        `Este código expira em ${CODE_EXPIRATION_MINUTES} minutos.`,

      html: `
        <div style="
          max-width:560px;
          margin:0 auto;
          font-family:Arial,sans-serif;
          color:#111827;
        ">
          <h2>${title}</h2>

          <p>${description}</p>

          <div style="
            margin:28px 0;
            padding:20px;
            border-radius:12px;
            background:#f3f4f6;
            text-align:center;
          ">
            <span style="
              font-size:32px;
              font-weight:700;
              letter-spacing:8px;
            ">
              ${code}
            </span>
          </div>

          <p>
            Este código expira em
            <strong>${CODE_EXPIRATION_MINUTES} minutos</strong>.
          </p>

          <p style="
            color:#6b7280;
            font-size:13px;
          ">
            Se você não solicitou esta ação,
            ignore este e-mail.
          </p>
        </div>
      `,
    });
  } catch (error) {
    await consumeVerificationCode(
      createdCode.id,
    );

    throw error;
  }
}

/* =========================================================
   VALIDAR CÓDIGO DE VERIFICAÇÃO
   ========================================================= */

export async function validateVerificationCode({
  userId,
  email,
  purpose,
  code,
}: {
  userId: string;
  email: string;
  purpose: VerificationPurpose;
  code: string;
}) {
  const verification =
    await findLatestActiveVerificationCode({
      userId,
      targetEmail:
        email.trim().toLowerCase(),
      purpose,
    });

  if (!verification) {
    throw new AppError(
      "Código inválido ou expirado",
      400,
    );
  }

  const valid = codesAreEqual(
    verification.code_hash,
    code,
  );

  if (!valid) {
    const updated =
      await registerFailedVerificationAttempt(
        verification.id,
      );

    const remainingAttempts = Math.max(
      Number(updated.max_attempts) -
        Number(updated.attempts),
      0,
    );

    if (remainingAttempts === 0) {
      throw new AppError(
        "Código inválido. O limite de tentativas foi atingido.",
        400,
      );
    }

    throw new AppError(
      `Código inválido. Você ainda possui ${remainingAttempts} tentativa(s).`,
      400,
    );
  }

  await consumeVerificationCode(
    verification.id,
  );
}

/* =========================================================
   ALTERAÇÃO DE SENHA - USUÁRIO LOGADO
   ========================================================= */

export async function changeOwnPassword(
  userId: string,
  data: {
    current_password: string;
    new_password: string;
  },
) {
  const user =
    await findUserWithPasswordById(userId);

  if (!user) {
    throw new AppError(
      "Usuário não encontrado",
      404,
    );
  }

  const currentPasswordIsValid =
    await bcrypt.compare(
      data.current_password,
      user.password,
    );

  if (!currentPasswordIsValid) {
    throw new AppError(
      "Senha atual incorreta",
      400,
    );
  }

  const samePassword =
    await bcrypt.compare(
      data.new_password,
      user.password,
    );

  if (samePassword) {
    throw new AppError(
      "A nova senha deve ser diferente da senha atual",
      400,
    );
  }

  const hashedPassword =
    await bcrypt.hash(
      data.new_password,
      10,
    );

  await updateUserPassword(
    userId,
    hashedPassword,
  );

  try {
    await sendEmailService({
      to: user.email,

      subject:
        "Sua senha do Serviu foi alterada",

      message:
        "Sua senha do Serviu foi alterada com sucesso. Se você não realizou esta alteração, entre em contato com o suporte.",

      html: `
        <h2>Senha alterada</h2>

        <p>
          Sua senha do Serviu foi alterada
          com sucesso.
        </p>

        <p>
          Se você não realizou esta alteração,
          entre em contato com o suporte.
        </p>
      `,
    });
  } catch (error) {
    console.error(
      "Erro ao enviar aviso de alteração de senha:",
      error,
    );
  }

  return {
    message:
      "Senha alterada com sucesso",
  };
}

/* =========================================================
   VERIFICAÇÃO DO E-MAIL ATUAL
   ========================================================= */

export async function requestOwnEmailVerification(
  userId: string,
) {
  const user =
    await findUserById(userId);

  if (!user) {
    throw new AppError(
      "Usuário não encontrado",
      404,
    );
  }

  if (user.email_verified) {
    return {
      message:
        "Este e-mail já está verificado",
    };
  }

  await sendVerificationCode({
    userId,
    email: user.email,
    purpose: "EMAIL_VERIFICATION",

    subject:
      "Código de verificação - Serviu",

    title:
      "Verifique seu e-mail",

    description:
      "Use o código abaixo para confirmar seu endereço de e-mail no Serviu.",
  });

  return {
    message:
      "Código de verificação enviado",
  };
}

export async function confirmOwnEmailVerification(
  userId: string,
  code: string,
) {
  const user =
    await findUserById(userId);

  if (!user) {
    throw new AppError(
      "Usuário não encontrado",
      404,
    );
  }

  if (user.email_verified) {
    return {
      message:
        "Este e-mail já está verificado",
      user,
    };
  }

  await validateVerificationCode({
    userId,
    email: user.email,
    purpose: "EMAIL_VERIFICATION",
    code,
  });

  const updatedUser =
    await markUserEmailAsVerified(userId);

  return {
    message:
      "E-mail verificado com sucesso",
    user: updatedUser,
  };
}

/* =========================================================
   ALTERAÇÃO DO E-MAIL
   ========================================================= */

export async function requestOwnEmailChange(
  userId: string,
  data: {
    new_email: string;
    current_password: string;
  },
) {
  const user =
    await findUserWithPasswordById(userId);

  if (!user) {
    throw new AppError(
      "Usuário não encontrado",
      404,
    );
  }

  const newEmail =
    data.new_email
      .trim()
      .toLowerCase();

  if (
    newEmail ===
    user.email.trim().toLowerCase()
  ) {
    throw new AppError(
      "O novo e-mail deve ser diferente do e-mail atual",
      400,
    );
  }

  const passwordIsValid =
    await bcrypt.compare(
      data.current_password,
      user.password,
    );

  if (!passwordIsValid) {
    throw new AppError(
      "Senha atual incorreta",
      400,
    );
  }

  const existingUser =
    await findUserByEmail(newEmail);

  if (
    existingUser &&
    existingUser.id !== userId
  ) {
    throw new AppError(
      "Este e-mail já está sendo utilizado",
      409,
    );
  }

  await sendVerificationCode({
    userId,
    email: newEmail,
    purpose: "EMAIL_CHANGE",

    subject:
      "Confirme seu novo e-mail - Serviu",

    title:
      "Confirme seu novo e-mail",

    description:
      "Use o código abaixo para confirmar a alteração do seu endereço de e-mail no Serviu.",
  });

  return {
    message:
      "Código enviado para o novo e-mail",
  };
}

export async function confirmOwnEmailChange(
  userId: string,
  data: {
    new_email: string;
    code: string;
  },
) {
  const currentUser =
    await findUserById(userId);

  if (!currentUser) {
    throw new AppError(
      "Usuário não encontrado",
      404,
    );
  }

  const newEmail =
    data.new_email
      .trim()
      .toLowerCase();

  const existingUser =
    await findUserByEmail(newEmail);

  if (
    existingUser &&
    existingUser.id !== userId
  ) {
    throw new AppError(
      "Este e-mail já está sendo utilizado",
      409,
    );
  }

  await validateVerificationCode({
    userId,
    email: newEmail,
    purpose: "EMAIL_CHANGE",
    code: data.code,
  });

  let updatedUser;

  try {
    updatedUser =
      await updateUserEmailById(
        userId,
        newEmail,
      );
  } catch (error: any) {
    if (error?.code === "23505") {
      throw new AppError(
        "Este e-mail já está sendo utilizado",
        409,
      );
    }

    throw error;
  }

  try {
    await sendEmailService({
      to: currentUser.email,

      subject:
        "Seu e-mail do Serviu foi alterado",

      message:
        `O e-mail da sua conta Serviu foi alterado para ${newEmail}. Se você não realizou esta alteração, entre em contato com o suporte.`,

      html: `
        <h2>E-mail alterado</h2>

        <p>
          O e-mail da sua conta Serviu
          foi alterado para:
        </p>

        <p>
          <strong>${newEmail}</strong>
        </p>

        <p>
          Se você não realizou esta alteração,
          entre em contato com o suporte.
        </p>
      `,
    });
  } catch (error) {
    console.error(
      "Erro ao enviar aviso para o e-mail antigo:",
      error,
    );
  }

  return {
    message:
      "E-mail alterado com sucesso",
    user: updatedUser,
  };
}

/* =========================================================
   ESQUECI MINHA SENHA
   ========================================================= */

export async function requestPasswordReset(
  email: string,
) {
  /*
    Mensagem genérica:
    não revela se determinado e-mail
    existe ou não no sistema.
  */
  const genericResponse = {
    message:
      "Se existir uma conta com este e-mail, enviaremos um código de recuperação.",
  };

  const normalizedEmail =
    email.trim().toLowerCase();

  const user =
    await findUserByEmail(
      normalizedEmail,
    );

  // Cadastro público não confirmado
  // não pode usar recuperação de senha.
  if (
    !user ||
    (
      user.registration_source === "PUBLIC" &&
      !user.email_verified
    )
  ) {
    return genericResponse;
  }

  try {
    await sendVerificationCode({
      userId: user.id,
      email: normalizedEmail,
      purpose: "PASSWORD_RESET",

      subject:
        "Recuperação de senha - Serviu",

      title:
        "Redefinição de senha",

      description:
        "Use o código abaixo para redefinir sua senha do Serviu.",
    });
  } catch (error) {
    /*
      Não entregamos informações sobre
      existência da conta nesta rota.
    */
    console.error(
      "Erro ao solicitar recuperação de senha:",
      error,
    );
  }

  return genericResponse;
}

export async function resetPassword(
  data: {
    email: string;
    code: string;
    new_password: string;
  },
) {
  const normalizedEmail =
    data.email
      .trim()
      .toLowerCase();

  const user =
    await findUserByEmail(
      normalizedEmail,
    );

  // Impede que recuperação de senha
  // confirme um cadastro público pendente.
  if (
    !user ||
    (
      user.registration_source === "PUBLIC" &&
      !user.email_verified
    )
  ) {
    throw new AppError(
      "Código inválido ou expirado",
      400,
    );
  }

  await validateVerificationCode({
    userId: user.id,
    email: normalizedEmail,
    purpose: "PASSWORD_RESET",
    code: data.code,
  });

  const hashedPassword =
    await bcrypt.hash(
      data.new_password,
      10,
    );

  await updateUserPassword(
    user.id,
    hashedPassword,
  );

  /*
    Como o usuário comprovou que possui
    acesso ao endereço recebendo o código,
    podemos marcar o e-mail como verificado.
  */
  if (!user.email_verified) {
    await markUserEmailAsVerified(
      user.id,
    );
  }

  try {
    await sendEmailService({
      to: user.email,

      subject:
        "Sua senha do Serviu foi redefinida",

      message:
        "Sua senha do Serviu foi redefinida com sucesso. Se você não realizou esta alteração, entre em contato com o suporte.",

      html: `
        <h2>Senha redefinida</h2>

        <p>
          Sua senha do Serviu foi
          redefinida com sucesso.
        </p>

        <p>
          Se você não realizou esta alteração,
          entre em contato com o suporte.
        </p>
      `,
    });
  } catch (error) {
    console.error(
      "Erro ao enviar aviso de redefinição de senha:",
      error,
    );
  }

  return {
    message:
      "Senha redefinida com sucesso",
  };
}
