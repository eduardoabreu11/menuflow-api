import { pool } from "../database/database.js";

import type { UserRole } from "../config/jwt.js";

export type User = {
  id: string;
  name: string;
  email: string;
  password: string;
  role: UserRole;
  is_active: boolean;

  email_verified: boolean;
  email_verified_at: Date | null;

  created_at: Date;
  updated_at: Date;
};

export type PublicUser = Omit<User, "password">;

type CreateUserData = {
  name: string;
  email: string;
  cpf: string;
  password: string;
  role: UserRole;
};

type UpdateUserData = {
  name?: string;
  email?: string;
  role?: UserRole;
};


/* =========================================================
   BUSCAR USUÁRIO POR E-MAIL
   ========================================================= */

export async function findUserByEmail(
  email: string,
) {
  const result = await pool.query(
    `
    SELECT *
    FROM users
    WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))
    `,
    [email],
  );

  return result.rows[0];
}


/* =========================================================
   BUSCAR USUÁRIO POR ID
   SEM RETORNAR SENHA
   ========================================================= */

export async function findUserById(
  id: string,
) {
  const result = await pool.query(
    `
    SELECT
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    FROM users
    WHERE id = $1
    `,
    [id],
  );

  return result.rows[0];
}


/* =========================================================
   BUSCAR USUÁRIO POR ID
   COM SENHA
   ========================================================= */

export async function findUserWithPasswordById(
  id: string,
) {
  const result = await pool.query(
    `
    SELECT
      id,
      name,
      email,
      password,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    FROM users
    WHERE id = $1
    `,
    [id],
  );

  return result.rows[0];
}


/* =========================================================
   LISTAR USUÁRIOS
   ========================================================= */

export async function listUsers() {
  const result = await pool.query(
    `
    SELECT
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    FROM users
    ORDER BY created_at DESC
    `,
  );

  return result.rows;
}


/* =========================================================
   CRIAR USUÁRIO
   ========================================================= */

export async function createUser(
  data: CreateUserData,
) {
  const result = await pool.query(
    `
    INSERT INTO users (
      name,
      email,
      cpf,
      password,
      role,
      is_active
    )
    VALUES (
      $1,
      LOWER(TRIM($2)),
      $3,
      $4,
      $5,
      true
    )
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    [
      data.name.trim(),
      data.email,
      data.cpf,
      data.password,
      data.role,
    ],
  );

  return result.rows[0];
}


/* =========================================================
   ATUALIZAR USUÁRIO
   USADO PRINCIPALMENTE PELO MASTER
   ========================================================= */

export async function updateUserById(
  id: string,
  data: UpdateUserData,
) {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (data.name !== undefined) {
    values.push(data.name.trim());

    fields.push(
      `name = $${values.length}`,
    );
  }

  if (data.email !== undefined) {
    values.push(data.email);

    fields.push(
      `email = LOWER(TRIM($${values.length}))`,
    );

    /*
      Como o endereço foi alterado diretamente
      pelo MASTER, o novo endereço ainda não foi
      confirmado pelo próprio usuário.
    */
    fields.push(
      "email_verified = false",
    );

    fields.push(
      "email_verified_at = NULL",
    );
  }

  if (data.role !== undefined) {
    values.push(data.role);

    fields.push(
      `role = $${values.length}`,
    );
  }

  if (fields.length === 0) {
    return findUserById(id);
  }

  values.push(id);

  const result = await pool.query(
    `
    UPDATE users
    SET
      ${fields.join(", ")},
      updated_at = NOW()
    WHERE id = $${values.length}
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    values,
  );

  return result.rows[0];
}

type CreatePendingPublicUserData = {
  name: string;
  email: string;
  cpf: string;
  whatsapp: string;
  password: string; // Senha já criptografada pelo service
};

export async function createPendingPublicUser(
  data: CreatePendingPublicUserData,
) {
  const result = await pool.query(
    `
    INSERT INTO users (
      name,
      email,
      cpf,
      whatsapp,
      password,
      role,
      is_active,
      email_verified,
      registration_source,
      registration_expires_at
    )
    VALUES (
      $1,
      LOWER(TRIM($2)),
      $3,
      $4,
      $5,
      'RESTAURANT_OWNER',
      false,
      false,
      'PUBLIC',
      NOW() + INTERVAL '24 hours'
    )
    RETURNING
      id,
      name,
      email,
      whatsapp,
      role,
      is_active,
      email_verified,
      registration_expires_at
    `,
    [
      data.name.trim(),
      data.email,
      data.cpf,
      data.whatsapp.trim(),
      data.password,
    ],
  );

  return result.rows[0];
}

export async function activateVerifiedPublicUser(
  userId: string,
) {
  const result = await pool.query(
    `
    UPDATE users
    SET
      email_verified = true,
      email_verified_at = NOW(),
      is_active = true,
      registration_expires_at = NULL,
      updated_at = NOW()
    WHERE id = $1
      AND registration_source = 'PUBLIC'
      AND email_verified = false
      AND is_active = false
      AND registration_expires_at > NOW()
    RETURNING
      id,
      name,
      email,
      whatsapp,
      role,
      is_active,
      email_verified
    `,
    [userId],
  );

  return result.rows[0];
}

export async function deleteExpiredPublicRegistrations() {
  const result = await pool.query(
    `
    DELETE FROM users AS u
    WHERE u.registration_source = 'PUBLIC'
      AND u.email_verified = false
      AND u.is_active = false
      AND u.registration_expires_at < NOW()

      AND NOT EXISTS (
        SELECT 1
        FROM restaurants r
        WHERE r.owner_user_id = u.id
      )

      AND NOT EXISTS (
        SELECT 1
        FROM subscriptions s
        WHERE s.owner_user_id = u.id
      )

      AND NOT EXISTS (
        SELECT 1
        FROM payments p
        WHERE p.owner_user_id = u.id
      )

      AND NOT EXISTS (
        SELECT 1
        FROM payment_reminders pr
        WHERE pr.owner_user_id = u.id
      )

    RETURNING u.id
    `,
  );

  return result.rowCount ?? 0;
}

/* =========================================================
   ALTERAR E-MAIL APÓS CONFIRMAÇÃO DO CÓDIGO
   ========================================================= */

export async function updateUserEmailById(
  userId: string,
  email: string,
) {
  const result = await pool.query(
    `
    UPDATE users
    SET
      email = LOWER(TRIM($1)),
      email_verified = true,
      email_verified_at = NOW(),
      updated_at = NOW()
    WHERE id = $2
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    [
      email,
      userId,
    ],
  );

  return result.rows[0];
}


/* =========================================================
   MARCAR E-MAIL COMO VERIFICADO
   ========================================================= */

export async function markUserEmailAsVerified(
  userId: string,
) {
  const result = await pool.query(
    `
    UPDATE users
    SET
      email_verified = true,
      email_verified_at = NOW(),
      updated_at = NOW()
    WHERE id = $1
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    [userId],
  );

  return result.rows[0];
}


/* =========================================================
   ATIVAR USUÁRIO
   ========================================================= */

export async function activateUserById(
  id: string,
) {
  const result = await pool.query(
    `
    UPDATE users
    SET
      is_active = true,
      updated_at = NOW()
    WHERE id = $1
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    [id],
  );

  return result.rows[0];
}


/* =========================================================
   DESATIVAR USUÁRIO
   ========================================================= */

export async function disableUserById(
  id: string,
) {
  const result = await pool.query(
    `
    UPDATE users
    SET
      is_active = false,
      updated_at = NOW()
    WHERE id = $1
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    [id],
  );

  return result.rows[0];
}


/* =========================================================
   EXCLUIR USUÁRIO
   ========================================================= */

export async function deleteUserById(
  id: string,
) {
  const result = await pool.query(
    `
    DELETE FROM users
    WHERE id = $1
    RETURNING
      id,
      name,
      email,
      role,
      is_active,
      email_verified,
      email_verified_at,
      created_at,
      updated_at
    `,
    [id],
  );

  return result.rows[0];
}


/* =========================================================
   ALTERAR SENHA
   ========================================================= */

export async function updateUserPassword(
  userId: string,
  hashedPassword: string,
) {
  const result = await pool.query(
    `
    UPDATE users
    SET
      password = $1,
      updated_at = NOW()
    WHERE id = $2
    RETURNING id
    `,
    [
      hashedPassword,
      userId,
    ],
  );

  return result.rows[0];
}