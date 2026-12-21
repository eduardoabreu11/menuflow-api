import { productionPixPilotOwner } from "./asaasPixProductionPilotPolicy.js";
// Internal SQL fragments: alias s must be the subscriptions table.
// Positive identification: a linked ASAAS PIX payment, applied to this exact period.
// Narrow proof of a migrated paid card period. No new table is referenced by
// shared access SQL, so legacy Production queries remain schema-compatible.
export const CARD_TO_PIX_MARKER = `p.gateway_response->'cardToPix'->>'origin'='SERVIU_CARD_TO_PIX_V1'
  AND p.gateway_response->'cardToPix'->>'stage'='APPLIED'
  AND NULLIF(p.gateway_response->'cardToPix'->>'intentId','') IS NOT NULL
  AND NULLIF(p.gateway_response->'cardToPix'->>'appliedAt','') IS NOT NULL
  AND p.gateway_response->>'subscription'=p.gateway_response->'cardToPix'->>'remoteSubscriptionId'
  AND p.gateway_response->>'customer'=p.gateway_response->'cardToPix'->>'customer'
  AND p.gateway_response->>'checkoutSession'=p.gateway_response->'cardToPix'->>'checkoutId'
  AND p.gateway_response->'cardToPix'->>'futurePaymentId' ~ '^pay_[A-Za-z0-9_]+$'
  AND p.gateway_response->'cardToPix'->>'remoteSubscriptionId' ~ '^sub_[A-Za-z0-9_]+$'`;
// Alias c = checkout. Only the original PAID checkout proved by the immutable
// historical payment is exempt from PIX's checkout-conflict checks.
export const HISTORIC_CARD_CHECKOUT = `EXISTS (SELECT 1 FROM payments h
  WHERE c.status='PAID' AND c.asaas_subscription_id IS NOT NULL
    AND h.owner_user_id=c.owner_user_id AND h.subscription_id=c.subscription_id
    AND h.status='PAID' AND h.paid_at IS NOT NULL AND h.gateway_provider='ASAAS' AND h.gateway_status IN ('CONFIRMED','RECEIVED')
    AND ${CARD_TO_PIX_MARKER.replace(/\bp\./g,'h.')}
    AND h.gateway_response->'cardToPix'->>'checkoutLocalId'=c.id::text
    AND h.gateway_response->'cardToPix'->>'checkoutId'=c.asaas_checkout_id
    AND h.gateway_response->'cardToPix'->>'remoteSubscriptionId'=c.asaas_subscription_id
    AND h.gateway_response->'cardToPix'->>'customer'=c.asaas_customer_id
    AND EXISTS(SELECT 1 FROM payments f WHERE f.subscription_id=h.subscription_id AND f.owner_user_id=h.owner_user_id
      AND f.id::text=h.gateway_response->'cardToPix'->>'futureLocalId'
      AND f.gateway_payment_id=h.gateway_response->'cardToPix'->>'futurePaymentId'
      AND f.due_date::text=h.gateway_response->'cardToPix'->>'targetDue'
      AND f.gateway_provider='ASAAS' AND f.status='CANCELED' AND f.gateway_status='DELETED' AND f.paid_at IS NULL
      AND f.gateway_response->>'origin'='SERVIU_CARD_TO_PIX_V1' AND f.gateway_response->>'stage'='CARD_TO_PIX_REMOVED'
      AND f.gateway_response->>'deleted'='true' AND f.gateway_response->>'intentId'=h.gateway_response->'cardToPix'->>'intentId'))`;
export const PIX_PERIOD = `p.subscription_id = s.id AND p.owner_user_id = s.owner_user_id
  AND p.gateway_provider = 'ASAAS' AND p.status = 'PAID' AND p.paid_at IS NOT NULL
  AND p.gateway_payment_id ~ '^pay_[A-Za-z0-9_]+$'
  AND ((p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1'
  AND p.gateway_response ->> 'stage' = 'LINKED'
  AND NULLIF(p.gateway_response ->> 'pixRenewalAppliedAt', '') IS NOT NULL)
  OR (s.asaas_subscription_id IS NULL AND ${CARD_TO_PIX_MARKER}
    AND p.gateway_response->'cardToPix'->>'targetDue'=s.next_billing_date::text
    AND EXISTS(SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id=s.owner_user_id AND c.subscription_id=s.id
      AND c.id::text=p.gateway_response->'cardToPix'->>'checkoutLocalId' AND ${HISTORIC_CARD_CHECKOUT})))
  AND (p.due_date + INTERVAL '1 month')::date = s.next_billing_date`;
export const PIX_NO_CARD = `s.asaas_subscription_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id = s.owner_user_id
    AND c.status = 'PAID' AND c.asaas_subscription_id IS NOT NULL AND NOT (${HISTORIC_CARD_CHECKOUT}))`;
export const PIX_CURRENT = `s.next_billing_date + 3 >= (NOW() AT TIME ZONE 'America/Fortaleza')::date`;
export const PIX_LOCAL_DATABASE = `current_database() IN ('serviu_dev', 'serviu_access_test')
  AND host(inet_server_addr()) IN ('127.0.0.1', '::1')`;
export const PIX_ACCESS_PROOF = `${PIX_NO_CARD} AND ${PIX_CURRENT} AND ${PIX_LOCAL_DATABASE}
  AND EXISTS (SELECT 1 FROM payments p WHERE ${PIX_PERIOD})`;
export const PIX_IDENTIFIED = `s.asaas_subscription_id IS NULL AND EXISTS (
  SELECT 1 FROM payments p WHERE p.subscription_id = s.id AND p.owner_user_id = s.owner_user_id
    AND p.gateway_provider = 'ASAAS' AND (p.gateway_response ->> 'origin' = 'SERVIU_PIX_MONTHLY_V1' OR (p.status='PAID' AND p.paid_at IS NOT NULL AND ${CARD_TO_PIX_MARKER})))`;
// Read-only entitlement is intentionally independent of the mutation flags.
// Production requires the explicit official API endpoint and the Render DB scope.
export function pixEntitlementScope(env: NodeJS.ProcessEnv = process.env): 'sandbox' | 'production' | null {
  const local = ['localhost', '127.0.0.1', '::1'].includes(env.DB_HOST ?? '');
  if (env.ASAAS_ENV === 'sandbox' && local) return 'sandbox';
  if (env.ASAAS_ENV === 'production' &&
      env.ASAAS_BASE_URL?.trim().replace(/\/+$/, '') === 'https://api.asaas.com/v3' &&
      env.DB_NAME === 'serviu_ovi3' &&
      /^dpg-[a-z0-9-]+(?:\.[a-z0-9-]+\.render\.com)?$/i.test(env.DB_HOST ?? '')) return 'production';
  return null;
}
export const PIX_PRODUCTION_DATABASE = `current_database() = 'serviu_ovi3'
  AND current_schema() = 'public'
  AND host(inet_server_addr()) NOT IN ('127.0.0.1', '::1')`;
export function pixEntitlementProof(env: NodeJS.ProcessEnv = process.env): string {
  const scope = pixEntitlementScope(env);
  if (scope === 'sandbox') return PIX_ACCESS_PROOF;
  if (scope !== 'production') return 'FALSE';
  return `${PIX_NO_CARD} AND ${PIX_CURRENT} AND ${PIX_PRODUCTION_DATABASE}
    AND EXISTS (SELECT 1 FROM payments p WHERE ${PIX_PERIOD})`;
}
export function pixEntitlementEnabled(): boolean {
  return pixEntitlementScope() !== null;
}
// Mutations/generation/recovery remain Sandbox-only.
export function pixAccessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (pixEntitlementScope(env) === 'sandbox' || productionPixPilotOwner(env)!==null) &&
    env.ASAAS_PIX_MONTHLY_CREATION_ENABLED === 'true' &&
    env.ASAAS_PIX_MONTHLY_RENEWAL_ENABLED === 'true' &&
    env.ASAAS_PIX_MONTHLY_ACCESS_ENABLED === 'true';
}
