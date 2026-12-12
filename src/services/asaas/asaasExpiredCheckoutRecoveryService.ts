import { pool } from "../../database/database.js";
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
import { listAsaasCheckoutPaymentIds } from "./asaasCheckoutPaymentDiscoveryService.js";

type Candidate = { id: string; owner_user_id: string; asaas_checkout_id: string };
export type ExpiredCheckoutRecoveryResult = {
  examined: number;
  expired: number;
  deferred: number;
  errors: number;
};

/**
 * Libera somente checkouts vencidos com EVIDENCIA de expiracao
 * recebida pelo webhook autenticado. O tempo local sozinho NUNCA
 * autoriza liberar nova contratacao.
 *
 * Nao cria cobrancas nem altera o Asaas. Rechecagem e UPDATE
 * condicionados em transacao com lock do proprietario.
 */
export async function recoverExpiredAsaasCheckouts(): Promise<ExpiredCheckoutRecoveryResult> {
  getAsaasAccessBaseUrl();
  const candidates = await pool.query<Candidate>(`
    SELECT c.id, c.owner_user_id, c.asaas_checkout_id
    FROM asaas_checkout_sessions c
    WHERE c.status = 'PENDING'
      AND c.asaas_checkout_id IS NOT NULL
      AND c.expires_at < NOW()
      AND EXISTS (
        SELECT 1 FROM asaas_webhook_events e
        WHERE e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
          AND e.payload -> 'checkout' ->> 'externalReference' = c.id::text
          AND e.event_name IN ('CHECKOUT_CREATED', 'CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
          AND (
            e.event_name IN ('CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
            OR e.payload -> 'checkout' ->> 'status' IN ('EXPIRED', 'CANCELED')
          )
      )
    ORDER BY c.expires_at ASC, c.id ASC
    LIMIT 10
  `);

  const result: ExpiredCheckoutRecoveryResult = {
    examined: candidates.rows.length, expired: 0, deferred: 0, errors: 0,
  };

  for (const candidate of candidates.rows) {
    try {
      // Mesmo havendo prova de expiracao, nunca liberar se o gateway
      // indicar QUALQUER cobranca. Em caso de falha de rede, manter PENDING.
      const ids = await listAsaasCheckoutPaymentIds(candidate.asaas_checkout_id);
      if (ids.length !== 0) { result.deferred++; continue; }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Segue a mesma ordem de locks da reserva de checkout.
        const owner = await client.query(`
          SELECT id FROM users WHERE id = $1 FOR UPDATE
        `, [candidate.owner_user_id]);
        if (owner.rowCount !== 1) {
          await client.query('ROLLBACK'); result.deferred++; continue;
        }

        const updated = await client.query(`
          UPDATE asaas_checkout_sessions c
          SET status = 'EXPIRED', updated_at = NOW()
          WHERE c.id = $1::uuid
            AND c.owner_user_id = $2::uuid
            AND c.asaas_checkout_id = $3
            AND c.status = 'PENDING'
            AND c.expires_at < NOW()
            AND EXISTS (
              SELECT 1 FROM asaas_webhook_events e
              WHERE e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
                AND e.payload -> 'checkout' ->> 'externalReference' = c.id::text
                AND e.event_name IN ('CHECKOUT_CREATED', 'CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
                AND (
                  e.event_name IN ('CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
                  OR e.payload -> 'checkout' ->> 'status' IN ('EXPIRED', 'CANCELED')
                )
            )
            AND NOT EXISTS (
              SELECT 1 FROM subscriptions s
              WHERE s.owner_user_id = c.owner_user_id AND s.status <> 'CANCELED'
            )
            AND NOT EXISTS (
              SELECT 1 FROM asaas_checkout_sessions p
              WHERE p.owner_user_id = c.owner_user_id AND p.status = 'PAID'
            )
            AND NOT EXISTS (
              SELECT 1 FROM asaas_webhook_events e
              WHERE e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
                AND (e.event_name = 'CHECKOUT_PAID'
                     OR e.payload -> 'checkout' ->> 'status' = 'PAID')
            )
            AND NOT EXISTS (
              SELECT 1 FROM payments p
              WHERE p.subscription_id = c.subscription_id
                AND p.gateway_provider = 'ASAAS'
            )
          RETURNING c.id
        `, [candidate.id, candidate.owner_user_id, candidate.asaas_checkout_id]);

        await client.query('COMMIT');
        if (updated.rowCount === 1) result.expired++;
        else result.deferred++;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* preserve original */ }
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      result.errors++;
      console.error('[ASAAS EXPIRED RECOVERY] Revisao falhou:', candidate.id,
        error instanceof Error ? error.message : 'erro desconhecido');
    }
  }
  return result;
}
