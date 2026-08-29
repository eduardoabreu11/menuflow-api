import { pool } from "../database/database.js";

export type VerificationPurpose =
  | "EMAIL_VERIFICATION"
  | "EMAIL_CHANGE"
  | "PASSWORD_RESET";

type CreateVerificationCodeData = {
  userId: string;
  targetEmail: string;
  purpose: VerificationPurpose;
  codeHash: string;
  expiresAt: Date;
};

type VerificationCodeLookup = {
  userId: string;
  targetEmail: string;
  purpose: VerificationPurpose;
};

export async function createVerificationCode(
  data: CreateVerificationCodeData,
) {
  const result = await pool.query(
    `
    INSERT INTO user_verification_codes (
      user_id,
      target_email,
      purpose,
      code_hash,
      expires_at
    )
    VALUES (
      $1,
      LOWER(TRIM($2)),
      $3,
      $4,
      $5
    )
    RETURNING *
    `,
    [
      data.userId,
      data.targetEmail,
      data.purpose,
      data.codeHash,
      data.expiresAt,
    ],
  );

  return result.rows[0];
}

export async function findLatestVerificationCode(
  data: VerificationCodeLookup,
) {
  const result = await pool.query(
    `
    SELECT *
    FROM user_verification_codes
    WHERE user_id = $1
      AND purpose = $2
      AND LOWER(TRIM(target_email)) = LOWER(TRIM($3))
    ORDER BY created_at DESC
    LIMIT 1
    `,
    [
      data.userId,
      data.purpose,
      data.targetEmail,
    ],
  );

  return result.rows[0];
}

export async function findLatestActiveVerificationCode(
  data: VerificationCodeLookup,
) {
  const result = await pool.query(
    `
    SELECT *
    FROM user_verification_codes
    WHERE user_id = $1
      AND purpose = $2
      AND LOWER(TRIM(target_email)) = LOWER(TRIM($3))
      AND consumed_at IS NULL
      AND expires_at > NOW()
      AND attempts < max_attempts
    ORDER BY created_at DESC
    LIMIT 1
    `,
    [
      data.userId,
      data.purpose,
      data.targetEmail,
    ],
  );

  return result.rows[0];
}

export async function countRecentVerificationCodes(
  data: VerificationCodeLookup,
  minutes: number,
) {
  const result = await pool.query(
    `
    SELECT COUNT(*)::int AS total
    FROM user_verification_codes
    WHERE user_id = $1
      AND purpose = $2
      AND LOWER(TRIM(target_email)) = LOWER(TRIM($3))
      AND created_at >= NOW() - ($4 * INTERVAL '1 minute')
    `,
    [
      data.userId,
      data.purpose,
      data.targetEmail,
      minutes,
    ],
  );

  return Number(result.rows[0]?.total ?? 0);
}

export async function consumeActiveVerificationCodes(
  data: VerificationCodeLookup,
) {
  await pool.query(
    `
    UPDATE user_verification_codes
    SET consumed_at = NOW()
    WHERE user_id = $1
      AND purpose = $2
      AND LOWER(TRIM(target_email)) = LOWER(TRIM($3))
      AND consumed_at IS NULL
    `,
    [
      data.userId,
      data.purpose,
      data.targetEmail,
    ],
  );
}

export async function consumeVerificationCode(
  id: number,
) {
  await pool.query(
    `
    UPDATE user_verification_codes
    SET consumed_at = NOW()
    WHERE id = $1
    `,
    [id],
  );
}

export async function registerFailedVerificationAttempt(
  id: number,
) {
  const result = await pool.query(
    `
    UPDATE user_verification_codes
    SET
      attempts = attempts + 1,
      consumed_at =
        CASE
          WHEN attempts + 1 >= max_attempts
            THEN NOW()
          ELSE consumed_at
        END
    WHERE id = $1
    RETURNING *
    `,
    [id],
  );

  return result.rows[0];
}