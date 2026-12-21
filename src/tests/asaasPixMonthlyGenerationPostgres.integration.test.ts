import {getPaymentMethodPanel,performPanelAction,recoverPaymentMethodChangeOnce} from '../services/asaas/asaasPaymentMethodPanel.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
const db=vi.hoisted(()=>({pool:undefined as import('pg').Pool|undefined}));
const remote=vi.hoisted(()=>({request:vi.fn()}));
vi.mock('../database/database.js',()=>({pool:{query:(sql:string,values?:unknown[])=>db.pool!.query(sql,values),connect:()=>db.pool!.connect()}}));
vi.mock('../services/asaas/asaasClient.js',()=>({asaasRequest:remote.request}));
vi.mock('../config/asaas.js',()=>({ensureAsaasConfigured:()=>({environment:'sandbox',baseUrl:'https://api-sandbox.asaas.com/v3'})}));
import { withPixPilotOwnerLock } from '../services/asaas/asaasPixMonthlyOnboardingService.js';
import { readChangeSnapshot } from '../services/asaas/asaasPaymentMethodChangeEvidence.js';
import { changePaidCardToPix } from '../services/asaas/asaasPaidCardToPix.js';
import { PIX_ACCESS_PROOF } from '../services/asaas/asaasPixMonthlyAccessPolicy.js';
import { reconcileAsaasPixMonthlyPaymentByPolling } from '../services/asaas/asaasPixMonthlyPaymentPollingService.js';
import { generateAsaasPixMonthlyDue } from '../services/asaas/asaasPixMonthlyGenerationService.js';
const enabled=process.env.RUN_SERVIU_PIX_PG_INTEGRATION==='1';
const schema=`payment_change_test_${randomUUID().replace(/-/g,'')}`;
const database='serviu_access_test';
const keys=['ASAAS_PAYMENT_METHOD_CHANGE_ENABLED','ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID','ASAAS_BASE_URL','ASAAS_PIX_MONTHLY_POLLING_ENABLED','ASAAS_PIX_MONTHLY_GENERATION_ENABLED','ASAAS_PIX_MONTHLY_RECOVERY_ENABLED','ASAAS_ENV','ASAAS_PIX_MONTHLY_CREATION_ENABLED','ASAAS_PIX_MONTHLY_RENEWAL_ENABLED','ASAAS_PIX_MONTHLY_ACCESS_ENABLED','ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED','ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID','DB_HOST'] as const;
const saved=keys.map(key=>[key,process.env[key]] as const);
let admin:Pool|undefined,created=false;
function options(){if(!process.env.PGPASSWORD)throw new Error('PGPASSWORD required');return {host:'localhost',port:5432,user:'postgres',database,password:process.env.PGPASSWORD,ssl:false,connectionTimeoutMillis:5000,statement_timeout:10000};}
async function check(p:Pool,expected?:string){const r=(await p.query<{db:string;addr:string;schema_name:string}>('SELECT current_database() AS db,host(inet_server_addr()) AS addr,current_schema() AS schema_name')).rows[0];if(!r||r.db!==database||!['127.0.0.1','::1'].includes(r.addr)||(expected!==undefined&&r.schema_name!==expected))throw new Error('Unsafe local DB');}
const pool=()=>db.pool!;
let input:{ownerUserId:string;restaurantId:string;planId:string};
const cpf='52998224725'; // synthetic public example; never taken from a real customer
let charge:Record<string,unknown>|undefined;
let prior:Record<string,unknown>|undefined;
let returned:Record<string,unknown>|undefined,removedSub:Record<string,unknown>|undefined,competing:Record<string,unknown>|undefined;
let paidCardScenario=false;
const customer='cus_pix_test';
function mockedAsaas(){
  remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{
    if(path==='/customers'&&opts?.method==='POST')return {id:customer,externalReference:opts.body?.externalReference,cpfCnpj:opts.body?.cpfCnpj};
    if(path===`/customers/${customer}`)return {id:customer,externalReference:input.ownerUserId,cpfCnpj:cpf};
    if(path==='/payments'&&opts?.method==='POST'){charge={...opts.body,id:'pay_pix_test',status:'PENDING',invoiceUrl:null};return charge;}
    if(path==='/payments/pay_pix_prior')return prior;
    if(path==='/payments/pay_returned_card')return returned;
    if(path==='/subscriptions/sub_returned_card')return removedSub;
    if(path.startsWith('/subscriptions/sub_returned_card/payments?'))return {data:paidCardScenario?[prior,returned]:[],hasMore:false};
    if(path.startsWith('/subscriptions?'))return {data:path.includes('deletedOnly=true')?(removedSub?.deleted===true?[removedSub]:[]):(paidCardScenario&&removedSub?.deleted!==true?[removedSub]:[]),hasMore:false};
    if(path.startsWith('/payments?'))return {data:[...(paidCardScenario&&returned?.deleted!==true?[returned]:[]),...(competing?[competing]:[])],hasMore:false};
    if(path==='/payments/pay_pix_test')return charge;
    if(path==='/payments/pay_pix_test/pixQrCode')return {encodedImage:'fake-base64',payload:'PIX-TEST',expirationDate:null};
    throw new Error(`Unexpected mocked path ${path}`);
  });
}
async function state(){return (await pool().query(`SELECT s.status,s.next_billing_date::text AS due,p.id AS payment_id,p.amount::text,p.gateway_response,p.gateway_payment_id,u.asaas_customer_id
 FROM subscriptions s JOIN payments p ON p.subscription_id=s.id JOIN users u ON u.id=s.owner_user_id WHERE s.owner_user_id=$1`,[input.ownerUserId])).rows;}
const posts=(path:string)=>remote.request.mock.calls.filter(([url,opts])=>url===path&&opts?.method==='POST');
describe.skipIf(!enabled)('PIX generation - isolated PostgreSQL, mocked Asaas',()=>{
 beforeAll(async()=>{
   admin=new Pool(options());await check(admin);await admin.query(`CREATE SCHEMA ${schema}`);created=true;
   db.pool=new Pool({...options(),max:6,options:`-c search_path=${schema} -c timezone=America/Fortaleza`});await check(pool(),schema);
   await pool().query(`CREATE TABLE users(id uuid PRIMARY KEY,role varchar,name varchar,email varchar,cpf varchar,asaas_customer_id varchar,updated_at timestamptz DEFAULT NOW());
     CREATE TABLE plans(id uuid PRIMARY KEY,name varchar,monthly_price numeric(10,2),is_active boolean,max_restaurants integer);
     CREATE TABLE restaurants(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),name varchar,slug varchar,description varchar,logo_url varchar,whatsapp varchar,phone varchar,address varchar,opening_hours varchar,status varchar DEFAULT 'ACTIVE',billing_blocked_at timestamptz,admin_blocked_at timestamptz,created_at timestamptz DEFAULT NOW(),updated_at timestamptz DEFAULT NOW());
     CREATE TABLE subscriptions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),status varchar,billing_pause_state varchar DEFAULT 'RUNNING',plan_name varchar,monthly_price numeric(10,2),started_at date,next_billing_date date,asaas_subscription_id varchar,created_at timestamptz DEFAULT NOW(),updated_at timestamptz DEFAULT NOW());
     CREATE UNIQUE INDEX sub_owner ON subscriptions(owner_user_id) WHERE status<>'CANCELED';
     CREATE TABLE payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),subscription_id uuid REFERENCES subscriptions(id),amount numeric(10,2),due_date date,status varchar,paid_at timestamptz,gateway_provider varchar,gateway_payment_id varchar,gateway_response jsonb,gateway_invoice_url varchar,gateway_status varchar,gateway_created_at timestamptz,gateway_updated_at timestamptz,updated_at timestamptz DEFAULT NOW());
     CREATE UNIQUE INDEX pay_month ON payments(subscription_id,EXTRACT(YEAR FROM due_date),EXTRACT(MONTH FROM due_date)) WHERE status<>'CANCELED';
     CREATE UNIQUE INDEX pay_gateway ON payments(gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;
     CREATE TABLE asaas_checkout_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid,subscription_id uuid,restaurant_id uuid,plan_id uuid,status varchar,asaas_subscription_id varchar,asaas_checkout_id varchar,asaas_customer_id varchar,amount numeric(10,2),checkout_url text,expires_at timestamptz,created_at timestamptz DEFAULT NOW());
     CREATE TABLE asaas_webhook_events(event_name text,payload jsonb,processed_at timestamptz);`);
   await pool().query(readFileSync(new URL('../database/migrations/024_asaas_payment_method_changes.sql',import.meta.url),'utf8'));
   console.log(`[PIX PG TEST] local database=${database}; isolated schema=${schema}`);
 },20000);
 afterAll(async()=>{for(const [key,value] of saved){if(value===undefined)delete process.env[key];else process.env[key]=value;}try{if(db.pool)await db.pool.end();}finally{try{if(created&&admin){await check(admin);await admin.query(`DROP SCHEMA ${schema} CASCADE`);console.log(`[PIX PG TEST] isolated schema removed: ${schema}`);}}finally{if(admin)await admin.end();}}},20000);
 beforeEach(async()=>{
   await pool().query('TRUNCATE asaas_webhook_events,asaas_payment_method_changes,payments,subscriptions,restaurants,users,plans,asaas_checkout_sessions');
   input={ownerUserId:randomUUID(),restaurantId:randomUUID(),planId:randomUUID()};
   Object.assign(process.env,{ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true',ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:input.ownerUserId,ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3',ASAAS_PIX_MONTHLY_POLLING_ENABLED:'true',ASAAS_PIX_MONTHLY_GENERATION_ENABLED:'true',ASAAS_PIX_MONTHLY_RECOVERY_ENABLED:'true',ASAAS_ENV:'sandbox',ASAAS_PIX_MONTHLY_CREATION_ENABLED:'true',ASAAS_PIX_MONTHLY_RENEWAL_ENABLED:'true',ASAAS_PIX_MONTHLY_ACCESS_ENABLED:'true',ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED:'true',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:input.ownerUserId,DB_HOST:'localhost'});
   await pool().query("INSERT INTO users(id,role,name,email,cpf) VALUES($1,'RESTAURANT_OWNER','Teste','teste@example.invalid',$2)",[input.ownerUserId,cpf]);
   await pool().query("INSERT INTO restaurants(id,owner_user_id,name,slug) VALUES($1,$2,'Teste','teste')",[input.restaurantId,input.ownerUserId]);
   await pool().query("INSERT INTO plans VALUES($1,'TEST',5.00,true,2)",[input.planId]);
   charge=undefined;prior=undefined;returned=undefined;removedSub=undefined;competing=undefined;paidCardScenario=false;remote.request.mockReset();mockedAsaas();
 });

 // The prior month is chosen from a valid calendar date. In months where the
 // requested boundary is not representable (e.g. 31st after February), choose
 // the nearest representable date and use its actual offset in assertions.
 async function seed(days:number) {
   const date=(await pool().query<{due:string;prior_due:string;days:number}>(`WITH a AS (SELECT (NOW() AT TIME ZONE 'America/Fortaleza')::date AS today),
     b AS (SELECT today, (today+$1::int-INTERVAL '1 month')::date AS prev FROM a)
     SELECT (prev+INTERVAL '1 month')::date::text AS due,prev::text AS prior_due,
       ((prev+INTERVAL '1 month')::date-today)::int AS days FROM b`,[days])).rows[0]!;
   const sub=randomUUID(),pay=randomUUID();
   await pool().query('UPDATE users SET asaas_customer_id=$1 WHERE id=$2',[customer,input.ownerUserId]);
   await pool().query(`INSERT INTO subscriptions(id,owner_user_id,restaurant_id,status,plan_name,monthly_price,started_at,next_billing_date)
       VALUES($1,$2,$3,'ACTIVE','TEST',5,$4::date,$5::date)`,[sub,input.ownerUserId,input.restaurantId,date.prior_due,date.due]);
   await pool().query(`INSERT INTO payments(id,owner_user_id,restaurant_id,subscription_id,amount,due_date,status,paid_at,gateway_provider,gateway_payment_id,gateway_response)
       VALUES($1,$2,$3,$4,5,$5::date,'PAID',NOW(),'ASAAS','pay_pix_prior',$6::jsonb)`,[pay,input.ownerUserId,input.restaurantId,sub,date.prior_due,JSON.stringify({origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',pixRenewalAppliedAt:new Date().toISOString()})]);
   prior={id:'pay_pix_prior',customer,externalReference:pay,billingType:'PIX',dueDate:date.prior_due,value:5,status:'RECEIVED'};
   return {sub,pay,...date};
 }
 it('emite na janela D-10 e nao duplica na segunda execucao',async()=>{
   const f=await seed(10);expect(f.days).toBeGreaterThanOrEqual(0);expect(f.days).toBeLessThanOrEqual(10);
   const result=await generateAsaasPixMonthlyDue();expect(result.decision).toBe('CREATED');
   expect(posts('/payments')).toHaveLength(1);expect(posts('/payments')[0]?.[1]?.body).toMatchObject({dueDate:f.due,value:5,billingType:'PIX',customer});
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'EXISTS',paymentId:result.paymentId});expect(posts('/payments')).toHaveLength(1);
   const rows=await state();expect(rows).toHaveLength(2);expect(rows.every(r=>r.status==='ACTIVE'&&r.due===f.due)).toBe(true);
 });
 it('nao emite antes de D-10',async()=>{
   // If calendar clamping shifts day 11 into the window, use a date farther away.
   const f=await seed(14);expect(f.days).toBeGreaterThan(10);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'NOT_DUE'});expect(remote.request).not.toHaveBeenCalled();
 });
 it('recusa emissao retroativa sem cobranca',async()=>{
   await seed(-2);expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(remote.request).not.toHaveBeenCalled();
 });
 it('nao repete POST apos timeout incerto',async()=>{
   await seed(7);const original=remote.request.getMockImplementation()!;
   remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{if(path==='/payments'&&opts?.method==='POST')throw new Error('timeout');return original(path,opts);});
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'ERROR'});expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});
   expect(posts('/payments')).toHaveLength(1);expect((await state()).some(r=>r.gateway_response.stage==='REQUESTED')).toBe(true);
 });
 it('recusa estorno anterior e divergencia remota',async()=>{
   await seed(7);prior={...prior,status:'REFUNDED'};expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});
   prior={...prior,status:'RECEIVED',value:6};expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(posts('/payments')).toHaveLength(0);
 });
 it('recusa cartao, falta de prova e checkout pendente',async()=>{
   const f=await seed(7);await pool().query("UPDATE subscriptions SET asaas_subscription_id='sub_test' WHERE id=$1",[f.sub]);expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});
   await pool().query('UPDATE subscriptions SET asaas_subscription_id=NULL');await pool().query("INSERT INTO asaas_checkout_sessions(owner_user_id,status) VALUES($1,'PENDING')",[input.ownerUserId]);expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});
   await pool().query('DELETE FROM asaas_checkout_sessions');await pool().query("UPDATE payments SET gateway_response='{}'::jsonb");expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(remote.request).not.toHaveBeenCalled();
 });
 it('serializa emissao concorrente e preserva competencia',async()=>{
   await seed(7);let release!:()=>void,entered!:()=>void;const barrier=new Promise<void>(r=>{release=r;});const ready=new Promise<void>(r=>{entered=r;});
   const holder=withPixPilotOwnerLock(input.ownerUserId,async()=>{entered();await barrier;});await ready;
   try{expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'ERROR'});expect(remote.request).not.toHaveBeenCalled();}finally{release();await holder;}
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'CREATED'});expect(posts('/payments')).toHaveLength(1);
 });
 async function returnedSeed(days:number){
   const f=await seed(days),id=randomUUID(),ch=randomUUID(),intent=randomUUID(),now=new Date().toISOString();
   await pool().query(`INSERT INTO asaas_checkout_sessions(id,owner_user_id,subscription_id,plan_id,status,asaas_checkout_id,asaas_customer_id,amount,expires_at)
      VALUES($1,$2,$3,$4,'CANCELED','checkout_returned',$5,5,NOW()-INTERVAL '2 hours')`,[ch,input.ownerUserId,f.sub,input.planId,customer]);
   await pool().query(`INSERT INTO asaas_payment_method_changes(id,owner_user_id,subscription_id,target_due_date,from_method,to_method,amount,asaas_customer_id,prior_pix_payment_id,status,resolved_at)
      VALUES($1,$2,$3,$4,'PIX','CREDIT_CARD',5,$5,$6,'CANCELED',NOW())`,[intent,input.ownerUserId,f.sub,f.due,customer,f.pay]);
   await pool().query(`INSERT INTO payments(id,owner_user_id,restaurant_id,subscription_id,amount,due_date,status,gateway_provider,gateway_payment_id,gateway_status,gateway_response)
     VALUES($1,$2,$3,$4,5,$5,'CANCELED','ASAAS','pay_returned_card','DELETED',$6::jsonb)`,[id,input.ownerUserId,input.restaurantId,f.sub,f.due,JSON.stringify({origin:'SERVIU_CARD_METHOD_CHANGE_V1',stage:'CARD_RETURNED_TO_PIX',id:'pay_returned_card',intentId:intent,customer,subscription:'sub_returned_card',checkoutSession:'checkout_returned',billingType:'CREDIT_CARD',dueDate:f.due,value:5,status:'DELETED',paymentDate:null,deleted:true,cancellationCheckoutLocalId:ch,cardReturnCheckoutLocalId:ch,cardReturnReservedAt:now,cardCancelRequestedAt:now,cardCancelConfirmedAt:now,cardReturnFinalizedAt:now})]);
   returned={id:'pay_returned_card',customer,subscription:'sub_returned_card',checkoutSession:'checkout_returned',billingType:'CREDIT_CARD',dueDate:f.due,value:5,status:'PENDING',deleted:true};
   removedSub={id:'sub_returned_card',customer,billingType:'CREDIT_CARD',cycle:'MONTHLY',value:5,status:'INACTIVE',deleted:true};
   return {f,id,ch,intent};
 }
 it('gera PIX na D-10 apos cancelamento comprovado, preserva historico e nao duplica',async()=>{
   const {f}=await returnedSeed(7);const made=await generateAsaasPixMonthlyDue();expect(made.decision).toBe('CREATED');
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'EXISTS',paymentId:made.paymentId});
   expect(posts('/payments')).toHaveLength(1);expect(await state()).toHaveLength(3);expect(posts('/payments')[0]?.[1]?.body).toMatchObject({billingType:'PIX',dueDate:f.due});
 });
 it('retorno PIX antes de D-10 nao consulta gateway nem emite',async()=>{
   await returnedSeed(14);expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'NOT_DUE'});expect(remote.request).not.toHaveBeenCalled();
 });
 it('bloqueia cancelamento comum ou intencao sem vinculo comprovado',async()=>{
   const {id,intent}=await returnedSeed(7);await pool().query('DELETE FROM asaas_payment_method_changes WHERE id=$1',[intent]);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(posts('/payments')).toHaveLength(0);
   await pool().query("UPDATE payments SET gateway_response='{}'::jsonb WHERE id=$1",[id]);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});
 });
 it('bloqueia PIX se cartao reaparece ou outra cobranca existe',async()=>{
   await returnedSeed(7);returned={...returned,deleted:false};expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'ERROR'});
   returned={...returned,deleted:true};competing={id:'pay_other',deleted:false};
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'ERROR'});expect(posts('/payments')).toHaveLength(0);
 });
 it('bloqueia checkout reaberto por evento tardio',async()=>{
   const {ch}=await returnedSeed(7);await pool().query("UPDATE asaas_checkout_sessions SET status='PAID' WHERE id=$1",[ch]);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(posts('/payments')).toHaveLength(0);
 });
 async function cardSeed(days=7){
   const f=await seed(days);paidCardScenario=true;
   const ch=randomUUID(),cid='checkout_paid_card',rid='sub_returned_card',pid='pay_pix_prior',fid='pay_returned_card';
   const next=(await pool().query<{next:string}>("SELECT ($1::date+INTERVAL '1 month')::date::text AS next",[f.due])).rows[0]!.next;
   prior={id:pid,customer,billingType:'CREDIT_CARD',subscription:rid,checkoutSession:cid,dueDate:f.prior_due,originalDueDate:f.prior_due,value:5,status:'RECEIVED',paymentDate:f.prior_due,deleted:false};
   returned={id:fid,customer,subscription:rid,checkoutSession:cid,billingType:'CREDIT_CARD',dueDate:f.due,originalDueDate:f.due,value:5,status:'PENDING',deleted:false};
   removedSub={id:rid,customer,billingType:'CREDIT_CARD',cycle:'MONTHLY',value:5,status:'ACTIVE',nextDueDate:next,deleted:false};
   await pool().query("UPDATE users SET asaas_customer_id=NULL WHERE id=$1",[input.ownerUserId]);
   await pool().query("UPDATE subscriptions SET asaas_subscription_id=$1 WHERE id=$2",[rid,f.sub]);
   await pool().query("UPDATE payments SET gateway_status='RECEIVED',gateway_response=$2::jsonb WHERE id=$1",[f.pay,JSON.stringify(prior)]);
   await pool().query(`INSERT INTO asaas_checkout_sessions(id,owner_user_id,subscription_id,restaurant_id,plan_id,status,asaas_checkout_id,asaas_subscription_id,asaas_customer_id,amount,expires_at)
      VALUES($1,$2,$3,$4,$5,'PAID',$6,$7,$8,5,NOW()-INTERVAL '2 hours')`,[ch,input.ownerUserId,f.sub,input.restaurantId,input.planId,cid,rid,customer]);
   await pool().query("INSERT INTO asaas_webhook_events VALUES('CHECKOUT_PAID',$1::jsonb,NOW())",[JSON.stringify({checkout:{id:cid,externalReference:ch}})]);
   const arg={ownerId:input.ownerUserId,expectedDue:f.due,remoteSubscriptionId:rid,priorPaymentId:pid,futurePaymentId:fid,checkoutId:cid};
   const get=<T>(path:string)=>remote.request(path,{method:'GET'}) as Promise<T>;
   const remove=vi.fn(async(_path:string)=>{returned={...returned,deleted:true};removedSub={...removedSub,status:'INACTIVE',deleted:true};return {deleted:true};});
   const change=(action:'preview'|'execute'|'reconcile'='execute')=>changePaidCardToPix(pool(),arg,action,get,remove);
   const access=async()=> (await pool().query<{allowed:boolean}>(`SELECT (${PIX_ACCESS_PROOF}) AS allowed FROM subscriptions s WHERE s.id=$1`,[f.sub])).rows[0]!.allowed;
   return {f,ch,change,remove,access,get};
 }
 it('painel: cartao com fatura futura fora de D-10 nao oferece troca',async()=>{
   const t=await cardSeed(14),owner=input.ownerUserId,post=vi.fn(async()=>({}));
   const g={get:t.get,post,remove:t.remove,callbackUrl:'https://serviu.example'};
   const choice={target:'PIX' as const,subscriptionId:t.f.sub,due:t.f.due,amount:'5.00'};
   expect(await getPaymentMethodPanel(pool(),owner,t.get)).toMatchObject({currentMethod:'CREDIT_CARD',canChoose:false,invoiceState:'NOT_OPEN'});
   await expect(performPanelAction(pool(),owner,{action:'confirm',choice},g)).rejects.toThrow();
   expect(t.remove).not.toHaveBeenCalled();expect(post).not.toHaveBeenCalled();
 });
 it('painel: descobre IDs do cartao no servidor, confirma troca e preserva acesso',async()=>{
   const t=await cardSeed(7),owner=input.ownerUserId,post=vi.fn(async()=>({}));
   const g={get:t.get,post,remove:t.remove,callbackUrl:'https://serviu.example'};
   const choice={target:'PIX' as const,subscriptionId:t.f.sub,due:t.f.due,amount:'5.00'};
   expect(await getPaymentMethodPanel(pool(),owner,t.get)).toMatchObject({currentMethod:'CREDIT_CARD',canChoose:true,invoiceState:'OPEN'});
   expect(await performPanelAction(pool(),owner,{action:'preview',choice},g)).toMatchObject({decision:'READY'});
   expect(t.remove).not.toHaveBeenCalled();
   expect(await performPanelAction(pool(),owner,{action:'confirm',choice},g)).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});
   expect(await getPaymentMethodPanel(pool(),owner)).toMatchObject({currentMethod:'PIX',due:t.f.due,change:null});
   expect(await t.access()).toBe(true);expect(t.remove).toHaveBeenCalledTimes(1);expect(post).not.toHaveBeenCalled();
   expect(posts('/payments')).toHaveLength(0);
 });
 it('painel: recupera exclusao ambigua com GET sem segundo DELETE',async()=>{
   const t=await cardSeed(7),owner=input.ownerUserId,post=vi.fn(async()=>({}));
   const g={get:t.get,post,remove:t.remove,callbackUrl:'https://serviu.example'};
   const choice={target:'PIX' as const,subscriptionId:t.f.sub,due:t.f.due,amount:'5.00'};
   t.remove.mockRejectedValueOnce(Error('timeout'));
   expect(await performPanelAction(pool(),owner,{action:'confirm',choice},g)).toMatchObject({decision:'REVIEW'});
   const state=await getPaymentMethodPanel(pool(),owner);expect(state.change?.stage).toBe('REVIEW');
   returned={...returned,deleted:true};removedSub={...removedSub,status:'INACTIVE',deleted:true};
   expect(await performPanelAction(pool(),owner,{action:'refresh',intentId:state.change!.id},g)).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});
   expect(t.remove).toHaveBeenCalledTimes(1);expect(post).not.toHaveBeenCalled();
 });
 it('automacao: recupera cartao para PIX apos DELETE incerto sem novo DELETE',async()=>{
   const t=await cardSeed(7),owner=input.ownerUserId,post=vi.fn(async()=>({}));
   const g={get:t.get,post,remove:t.remove,callbackUrl:'https://serviu.example'};
   const choice={target:'PIX' as const,subscriptionId:t.f.sub,due:t.f.due,amount:'5.00'};
   t.remove.mockRejectedValueOnce(Error('timeout'));
   expect(await performPanelAction(pool(),owner,{action:'confirm',choice},g)).toMatchObject({decision:'REVIEW'});
   expect(await recoverPaymentMethodChangeOnce(pool(),owner,g)).toMatchObject({decision:'REVIEW'});
   returned={...returned,deleted:true};removedSub={...removedSub,status:'INACTIVE',deleted:true};
   expect(await recoverPaymentMethodChangeOnce(pool(),owner,g)).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});
   expect(await recoverPaymentMethodChangeOnce(pool(),owner,g)).toMatchObject({decision:'IDLE'});
   expect(await t.access()).toBe(true);
   expect(t.remove).toHaveBeenCalledTimes(1);expect(post).not.toHaveBeenCalled();
 });
 it('cartao pago: preflight preserva registros sem DELETE',async()=>{
   const t=await cardSeed();expect(await t.change('preview')).toMatchObject({decision:'READY'});expect(t.remove).not.toHaveBeenCalled();expect(await t.access()).toBe(false);expect(await state()).toHaveLength(1);
 });
 it('cartao pago: migra, preserva checkout pago e acesso, emite um PIX, confirma e renova',async()=>{
   const t=await cardSeed();expect(await t.change()).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});expect(t.remove).toHaveBeenCalledTimes(1);
   expect(await t.change()).toMatchObject({decision:'ALREADY_APPLIED'});expect(t.remove).toHaveBeenCalledTimes(1);
   expect(await t.access()).toBe(true);
   expect((await pool().query('SELECT status,asaas_subscription_id FROM asaas_checkout_sessions WHERE id=$1',[t.ch])).rows[0]).toMatchObject({status:'PAID',asaas_subscription_id:'sub_returned_card'});
   const rows=await state();expect(rows).toHaveLength(2);expect(rows.every(r=>r.due===t.f.due&&r.status==='ACTIVE')).toBe(true);
   const made=await generateAsaasPixMonthlyDue();expect(made.decision).toBe('CREATED');expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'EXISTS'});expect(posts('/payments')).toHaveLength(1);
   charge={...charge,status:'RECEIVED',paymentDate:t.f.prior_due};
   if(!made.paymentId)throw Error('PIX ausente');
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,made.paymentId)).toMatchObject({decision:'ACTIVE',renewal:'APPLIED'});
   expect(await t.access()).toBe(true);expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'NOT_DUE'});
   const client=await pool().connect();try{const snap=await readChangeSnapshot(client,input.ownerUserId);expect(snap.snapshot.conflictingCheckouts).toBe(0);expect(snap.snapshot.priorPix?.id).toBe(made.paymentId);}finally{client.release();}
 });
 it('cartao pago: fora D-10 preserva acesso sem emitir PIX',async()=>{
   const t=await cardSeed(14);expect(await t.change()).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});expect(await t.access()).toBe(true);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'NOT_DUE'});expect(posts('/payments')).toHaveLength(0);
 });
 it('cartao pago: falha incerta conserva guarda, nao repete DELETE',async()=>{
   const t=await cardSeed();t.remove.mockRejectedValueOnce(Error('timeout'));
   expect(await t.change()).toMatchObject({decision:'REVIEW'});expect(await t.change()).toMatchObject({decision:'REVIEW'});expect(t.remove).toHaveBeenCalledTimes(1);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(posts('/payments')).toHaveLength(0);
   returned={...returned,deleted:true};removedSub={...removedSub,status:'INACTIVE',deleted:true};
   expect(await t.change('reconcile')).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});expect(t.remove).toHaveBeenCalledTimes(1);
 });
 it('cartao pago: recusa futuro pago e estorno anterior antes de DELETE',async()=>{
   const t=await cardSeed();returned={...returned,status:'RECEIVED',paymentDate:t.f.prior_due};expect(await t.change()).toMatchObject({decision:'REVIEW'});
   returned={...returned,status:'PENDING',paymentDate:null};prior={...prior,status:'REFUNDED'};expect(await t.change()).toMatchObject({decision:'REVIEW'});expect(t.remove).not.toHaveBeenCalled();
 });
 it('cartao pago: recusa concorrencia e cliente de outro owner',async()=>{
   const t=await cardSeed();competing={id:'pay_other'};expect(await t.change()).toMatchObject({decision:'REVIEW'});competing=undefined;
   await pool().query("INSERT INTO users(id,role,asaas_customer_id) VALUES($1,'RESTAURANT_OWNER',$2)",[randomUUID(),customer]);
   expect(await t.change()).toMatchObject({decision:'REVIEW'});expect(t.remove).not.toHaveBeenCalled();
 });
 it('cartao pago: rollback da finalizacao e recuperacao somente GET',async()=>{
   const t=await cardSeed();await pool().query("ALTER TABLE asaas_payment_method_changes ADD CONSTRAINT fail_applied CHECK(status<>'APPLIED')");
   try{expect(await t.change()).toMatchObject({decision:'REVIEW'});expect(await t.access()).toBe(false);expect((await pool().query("SELECT status FROM asaas_payment_method_changes")).rows[0]?.status).toBe('REVIEW');
     expect((await pool().query("SELECT asaas_subscription_id FROM subscriptions")).rows[0]?.asaas_subscription_id).toBe('sub_returned_card');}
   finally{await pool().query('ALTER TABLE asaas_payment_method_changes DROP CONSTRAINT fail_applied');}
   expect(await t.change('reconcile')).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});expect(t.remove).toHaveBeenCalledTimes(1);
 });
 it('cartao pago: cancela geracao se prova remota muda ou checkout concorrente aparece',async()=>{
   const t=await cardSeed();expect(await t.change()).toMatchObject({decision:'CARD_TO_PIX_APPLIED'});
   returned={...returned,deleted:false};expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'ERROR'});
   returned={...returned,deleted:true};await pool().query("INSERT INTO asaas_checkout_sessions(owner_user_id,status) VALUES($1,'PENDING')",[input.ownerUserId]);
   expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'REVIEW'});expect(posts('/payments')).toHaveLength(0);
 });
 it('desabilita geracao em Production ou sem flag',async()=>{
   await seed(7);process.env.ASAAS_PIX_MONTHLY_GENERATION_ENABLED='false';expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'DISABLED'});
   process.env.ASAAS_PIX_MONTHLY_GENERATION_ENABLED='true';process.env.ASAAS_ENV='production';expect(await generateAsaasPixMonthlyDue()).toMatchObject({decision:'DISABLED'});expect(remote.request).not.toHaveBeenCalled();
 });
});
