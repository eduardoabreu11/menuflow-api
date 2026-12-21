import {legacyCheckoutAllowed} from './asaasPaymentMethodLegacyIsolation.js';
import { pool } from "../../database/database.js";
import { getAsaasAccessBaseUrl } from "./asaasAccessEnvironment.js";
import { listAsaasCheckoutPaymentIds } from "./asaasCheckoutPaymentDiscoveryService.js";

type Candidate = { id: string; owner_user_id: string; asaas_checkout_id: string };
// Politica opcional, para homologacao controlada: so depois de janela extra
// e consulta remota sem pagamentos. Nunca habilitar sem aceitar o risco
// residual de um webhook de pagamento que ainda nao chegou.
const FALLBACK_GRACE_MINUTES = 60;
function isFallbackEnabled(): boolean {
  return process.env.ASAAS_EXPIRED_CHECKOUT_FALLBACK_ENABLED === "true";
}
export type ExpiredCheckoutRecoveryResult = {
  examined: number;
  expired: number;
  deferred: number;
  errors: number;
};

/**
 * Libera somente checkouts vencidos com EVIDENCIA de expiracao
 * recebida pelo webhook autenticado. Opcionalmente pode usar fallback
 * com janela extra e consulta remota SEM pagamentos, quando habilitado.
 * O fallback tem risco residual e permanece DESLIGADO por padrao.
 *
 * Nao cria cobrancas nem altera o Asaas. Rechecagem e UPDATE
 * condicionados em transacao com lock do proprietario.
 */
export async function recoverExpiredAsaasCheckouts(): Promise<ExpiredCheckoutRecoveryResult> {
  getAsaasAccessBaseUrl();
  const allowFallback = isFallbackEnabled();
  const candidates = await pool.query<Candidate>(`
    SELECT c.id, c.owner_user_id, c.asaas_checkout_id
    FROM asaas_checkout_sessions c
    WHERE (${legacyCheckoutAllowed('c')}) AND c.status = 'PENDING'
      AND c.asaas_checkout_id IS NOT NULL
      AND c.expires_at < NOW()
      AND (
        EXISTS (
        SELECT 1 FROM asaas_webhook_events e
        WHERE e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
          AND e.payload -> 'checkout' ->> 'externalReference' = c.id::text
          AND e.event_name IN ('CHECKOUT_CREATED', 'CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
          AND (
            e.event_name IN ('CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
            OR e.payload -> 'checkout' ->> 'status' IN ('EXPIRED', 'CANCELED')
          )
      )
        OR (
          $1::boolean = TRUE
          AND c.expires_at < NOW() - ($2::integer * INTERVAL '1 minute')
        )
      )
    ORDER BY c.expires_at ASC, c.id ASC
    LIMIT 10
  `, [allowFallback, FALLBACK_GRACE_MINUTES]);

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
          WHERE c.id = $1::uuid AND (${legacyCheckoutAllowed("c")})
            AND c.owner_user_id = $2::uuid
            AND c.asaas_checkout_id = $3
            AND c.status = 'PENDING'
            AND c.expires_at < NOW()
            AND (
              EXISTS (
        SELECT 1 FROM asaas_webhook_events e
        WHERE e.payload -> 'checkout' ->> 'id' = c.asaas_checkout_id
          AND e.payload -> 'checkout' ->> 'externalReference' = c.id::text
          AND e.event_name IN ('CHECKOUT_CREATED', 'CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
          AND (
            e.event_name IN ('CHECKOUT_EXPIRED', 'CHECKOUT_CANCELED')
            OR e.payload -> 'checkout' ->> 'status' IN ('EXPIRED', 'CANCELED')
          )
      )
              OR (
                $4::boolean = TRUE
                AND c.expires_at < NOW() - ($5::integer * INTERVAL '1 minute')
              )
            )
            AND c.subscription_id IS NULL
            AND c.asaas_subscription_id IS NULL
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
            AND NOT EXISTS (
              SELECT 1 FROM asaas_webhook_events e
              WHERE e.event_name LIKE 'PAYMENT_%'
                AND e.payload -> 'payment' ->> 'checkoutSession' = c.asaas_checkout_id
            )
          RETURNING c.id
        `, [candidate.id, candidate.owner_user_id, candidate.asaas_checkout_id, allowFallback, FALLBACK_GRACE_MINUTES]);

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
