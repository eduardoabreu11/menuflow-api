import {pixGatewayMatches,productionPixOriginAllowed} from '../services/asaas/asaasPixProductionPilotPolicy.js';
import type {Request,Response} from 'express';
import {pool} from '../database/database.js';
import {AppError} from '../utils/AppError.js';
import {asaasRequest,AsaasRejectedRequestError} from '../services/asaas/asaasClient.js';
import {asaasConfig} from '../config/asaas.js';
import {CheckoutPostRejected} from '../services/asaas/asaasPixToCardCheckout.js';
import {getPaymentMethodPanel,panelEnabled,parsePanelAction,performPanelAction} from '../services/asaas/asaasPaymentMethodPanel.js';

function owner(req:Request){if(req.user?.role!=='RESTAURANT_OWNER'||!req.user.id)throw new AppError('Acesso não autorizado',403);return req.user.id;}
function enabled(id:string){return panelEnabled(id)&&pixGatewayMatches(asaasConfig);}
const gateway={
  get:<T>(path:string)=>asaasRequest<T>(path,{method:'GET'}),
  post:async(path:string,body:unknown)=>{
    try{return await asaasRequest<{id?:string;link?:string}>(path,{method:'POST',body});}
    catch(e){if(e instanceof AsaasRejectedRequestError)throw new CheckoutPostRejected();throw e;}
  },
  remove:(path:string)=>asaasRequest<unknown>(path,{method:'DELETE'}),
  get callbackUrl(){return process.env.ASAAS_CHECKOUT_CALLBACK_BASE_URL??'';},
};
export async function getOwnerPaymentMethodController(req:Request,res:Response){
  const id=owner(req);res.setHeader('Cache-Control','no-store');
  if(!enabled(id))return res.json({enabled:false});
  try{return res.json(await getPaymentMethodPanel(pool,id,gateway.get));}
  catch{throw new AppError('Não foi possível verificar a forma de pagamento. Atualize antes de continuar.',409);}
}
export async function actOwnerPaymentMethodController(req:Request,res:Response){
  const id=owner(req);res.setHeader('Cache-Control','no-store');
  if(!enabled(id))throw new AppError('Troca de pagamento indisponível',403);
  // This pilot is explicitly local. JSON and exact local Origin prevent form
  // posts from other websites. No cookie or gateway identifiers in the body.
  if(!(process.env.ASAAS_ENV==='production'?productionPixOriginAllowed(req.get('origin')):req.get('origin')==='http://localhost:3000')||!req.is('application/json'))throw new AppError('Origem de teste não autorizada',403);
  const action=parsePanelAction(req.body);
  if(!action)throw new AppError('Solicitação de troca inválida',400);
  try{
    const result=await performPanelAction(pool,id,action,gateway);
    const status=await getPaymentMethodPanel(pool,id,gateway.get);
    // Never expose gateway IDs, customer information, raw errors or SQL.
    return res.json({decision:result.decision,status});
  }catch{throw new AppError('Não foi possível concluir a operação com segurança. Atualize a situação antes de tentar novamente.',409);}
}
