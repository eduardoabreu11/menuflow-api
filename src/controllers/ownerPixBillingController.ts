import { PIX_PROD_MUTATION_DB, pixGatewayMatches, productionPixOriginAllowed, pixNewContractsPaused } from '../services/asaas/asaasPixProductionPilotPolicy.js';
import type { Request, Response } from 'express';
import { pool } from '../database/database.js';
import { ensureAsaasConfigured } from '../config/asaas.js';
import { PIX_LOCAL_DATABASE, PIX_IDENTIFIED, HISTORIC_CARD_CHECKOUT } from '../services/asaas/asaasPixMonthlyAccessPolicy.js';
import { cancelOwnerInitialPixCheckout } from '../services/asaas/asaasPixMonthlyCancellationService.js';
import { AppError } from '../utils/AppError.js';
import { startOwnerPixCheckout, getOwnerCurrentPixPayment, isPixOnboardingPilot } from '../services/asaas/asaasPixMonthlyOnboardingService.js';
export async function startOwnerPixCheckoutController(req: Request,res: Response) {
  if(process.env.ASAAS_ENV==='production'&&(!productionPixOriginAllowed(req.get('origin'))||!req.is('application/json')))throw new AppError('Origem nao autorizada',403);
  if(req.user?.role!=='RESTAURANT_OWNER' || !req.user.id) throw new AppError('Acesso nao autorizado',403);
  const body=req.body;
  if(!body || typeof body.plan_id!=='string' || typeof body.restaurant_id!=='string' || Object.keys(body).some(k=>!['plan_id','restaurant_id'].includes(k))) throw new AppError('Informe apenas plan_id e restaurant_id',400);
  const payment=await startOwnerPixCheckout({ownerUserId:req.user.id,planId:body.plan_id,restaurantId:body.restaurant_id});
  res.setHeader('Cache-Control','no-store');
  return res.status(200).json({payment});
}
export async function getOwnerCurrentPixPaymentController(req: Request,res: Response) {
  if(req.user?.role!=='RESTAURANT_OWNER' || !req.user.id) throw new AppError('Acesso nao autorizado',403);
  const payment=await getOwnerCurrentPixPayment(req.user.id);
  res.setHeader('Cache-Control','no-store');
  return res.status(200).json({payment});
}

// Read-only discovery; never creates a customer, a charge or a subscription.
export async function getOwnerPixAvailabilityController(req: Request,res: Response) {
  if(req.user?.role!=='RESTAURANT_OWNER' || !req.user.id) throw new AppError('Acesso nao autorizado',403);
  res.setHeader('Cache-Control','no-store');
  const disabled = {enabled:false,is_pix:false,has_current_payment:false};
  if(!isPixOnboardingPilot(req.user.id) || !['ASAAS_PIX_MONTHLY_RENEWAL_ENABLED','ASAAS_PIX_MONTHLY_RECOVERY_ENABLED','ASAAS_PIX_MONTHLY_ACCESS_ENABLED','ASAAS_PIX_MONTHLY_GENERATION_ENABLED'].every(flag=>process.env[flag]==='true')) return res.json(disabled);
  const config=ensureAsaasConfigured();
  if(!pixGatewayMatches(config)) return res.json(disabled);
  const local=await pool.query<{safe:boolean}>(`SELECT (${process.env.ASAAS_ENV==='production'?PIX_PROD_MUTATION_DB:PIX_LOCAL_DATABASE}) AS safe`);
  if(local.rows[0]?.safe!==true) return res.json(disabled);
  const r=await pool.query<{is_pix:boolean;has_current_payment:boolean;card_conflict:boolean}>(`SELECT
    EXISTS(SELECT 1 FROM subscriptions s WHERE s.owner_user_id=$1 AND s.status<>'CANCELED' AND ${PIX_IDENTIFIED}) AS is_pix,
    EXISTS(SELECT 1 FROM subscriptions s JOIN payments p ON p.subscription_id=s.id AND p.owner_user_id=s.owner_user_id
      WHERE s.owner_user_id=$1 AND s.status<>'CANCELED' AND s.asaas_subscription_id IS NULL
      AND p.due_date=s.next_billing_date AND (p.status<>'CANCELED' OR
        (s.status='PENDING' AND p.gateway_response->>'stage'='LINKED' AND p.gateway_response ? 'initialPlanId'))
      AND p.gateway_provider='ASAAS'
      AND p.gateway_response->>'origin'='SERVIU_PIX_MONTHLY_V1') AS has_current_payment,
    EXISTS(SELECT 1 FROM asaas_checkout_sessions c WHERE c.owner_user_id=$1 AND c.status IN ('CREATING','PENDING','PAID','EXPIRED') AND NOT (${HISTORIC_CARD_CHECKOUT})) AS card_conflict`,[req.user.id]);
  const row=r.rows[0];
  if(!row || row.card_conflict || (pixNewContractsPaused()&&!row.is_pix&&!row.has_current_payment)) return res.json(disabled);
  return res.json({enabled:true,is_pix:row.is_pix,has_current_payment:row.has_current_payment});
}

export async function cancelOwnerInitialPixCheckoutController(req: Request,res: Response) {
  if(process.env.ASAAS_ENV==='production'&&(!productionPixOriginAllowed(req.get('origin'))||!req.is('application/json')))throw new AppError('Origem nao autorizada',403);
  if(req.user?.role!=='RESTAURANT_OWNER' || !req.user.id) throw new AppError('Acesso nao autorizado',403);
  const body=req.body;
  if(!body || typeof body.payment_id!=='string' || Object.keys(body).some(k=>k!=='payment_id')) throw new AppError('Informe apenas payment_id',400);
  const result=await cancelOwnerInitialPixCheckout(req.user.id,body.payment_id);
  res.setHeader('Cache-Control','no-store');
  return res.status(200).json(result);
}
