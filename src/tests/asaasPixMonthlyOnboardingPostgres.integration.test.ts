import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
const db=vi.hoisted(()=>({pool:undefined as import('pg').Pool|undefined}));
const remote=vi.hoisted(()=>({request:vi.fn()}));
vi.mock('../database/database.js',()=>({pool:{query:(sql:string,values?:unknown[])=>db.pool!.query(sql,values),connect:()=>db.pool!.connect()}}));
vi.mock('../services/asaas/asaasClient.js',()=>({asaasRequest:remote.request}));
vi.mock('../config/asaas.js',()=>({ensureAsaasConfigured:()=>({environment:'sandbox',baseUrl:'https://api-sandbox.asaas.com/v3'})}));
import { startOwnerPixCheckout,getOwnerCurrentPixPayment,withPixPilotOwnerLock } from '../services/asaas/asaasPixMonthlyOnboardingService.js';
import { cancelOwnerInitialPixCheckout } from '../services/asaas/asaasPixMonthlyCancellationService.js';
import { OWNER_PAYMENT_VISIBLE_SQL } from '../services/asaas/asaasOwnerBillingHistoryVisibility.js';
import { reconcileAsaasPixMonthlyPaymentByPolling, recoverAsaasPixMonthlyPaymentByPolling } from '../services/asaas/asaasPixMonthlyPaymentPollingService.js';
import { syncAsaasPixMonthlyWebhook } from '../services/asaas/asaasPixMonthlyWebhookSyncService.js';
import { createRestaurant } from '../repositories/restaurantRepository.js';
import { applyAsaasPixMonthlyRenewal } from '../services/asaas/asaasPixMonthlyRenewalService.js';
const enabled=process.env.RUN_SERVIU_PIX_PG_INTEGRATION==='1';
const schema=`pix_onboarding_test_${randomUUID().replace(/-/g,'')}`;
const database='serviu_access_test';
const keys=['ASAAS_ENV','ASAAS_PIX_MONTHLY_CREATION_ENABLED','ASAAS_PIX_MONTHLY_RENEWAL_ENABLED','ASAAS_PIX_MONTHLY_ACCESS_ENABLED','ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED','ASAAS_PIX_MONTHLY_POLLING_ENABLED','ASAAS_PIX_MONTHLY_RECOVERY_ENABLED','ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID','DB_HOST'] as const;
const saved=keys.map(key=>[key,process.env[key]] as const);
let admin:Pool|undefined,created=false;
function options(){if(!process.env.PGPASSWORD)throw new Error('PGPASSWORD required');return {host:'localhost',port:5432,user:'postgres',database,password:process.env.PGPASSWORD,ssl:false,connectionTimeoutMillis:5000,statement_timeout:10000};}
async function check(p:Pool,expected?:string){const r=(await p.query<{db:string;addr:string;schema_name:string}>('SELECT current_database() AS db,host(inet_server_addr()) AS addr,current_schema() AS schema_name')).rows[0];if(!r||r.db!==database||!['127.0.0.1','::1'].includes(r.addr)||(expected!==undefined&&r.schema_name!==expected))throw new Error('Unsafe local DB');}
const pool=()=>db.pool!;
let input:{ownerUserId:string;restaurantId:string;planId:string};
const cpf='52998224725'; // synthetic public example; never taken from a real customer
let charge:Record<string,unknown>|undefined;
const customer='cus_pix_test';
function mockedAsaas(){
  remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{
    if(path==='/customers'&&opts?.method==='POST')return {id:customer,externalReference:opts.body?.externalReference,cpfCnpj:opts.body?.cpfCnpj};
    if(path===`/customers/${customer}`)return {id:customer,externalReference:input.ownerUserId,cpfCnpj:cpf};
    if(path==='/payments'&&opts?.method==='POST'){const serial=posts('/payments').length;charge={...opts.body,id:serial===1?'pay_pix_test':`pay_pix_test_${serial}`,status:'PENDING',invoiceUrl:null,deleted:false};return charge;}
    if(path===`/payments/${charge?.id}`&&opts?.method==='DELETE'){charge={...charge,deleted:true};return {id:charge.id,deleted:true};}
    if(path===`/payments/${charge?.id}`)return charge;
    if(path===`/payments/${charge?.id}/pixQrCode`)return {encodedImage:'fake-base64',payload:'PIX-TEST',expirationDate:null};
    throw new Error(`Unexpected mocked path ${path}`);
  });
}
async function state(){return (await pool().query(`SELECT s.status,s.next_billing_date::text AS due,p.id AS payment_id,p.status AS payment_status,p.amount::text,p.gateway_response,p.gateway_payment_id,u.asaas_customer_id
 FROM subscriptions s JOIN payments p ON p.subscription_id=s.id JOIN users u ON u.id=s.owner_user_id WHERE s.owner_user_id=$1`,[input.ownerUserId])).rows;}
const posts=(path:string)=>remote.request.mock.calls.filter(([url,opts])=>url===path&&opts?.method==='POST');
const deletes=()=>remote.request.mock.calls.filter(([,opts])=>opts?.method==='DELETE');
const cancel=(id:string)=>cancelOwnerInitialPixCheckout(input.ownerUserId,id);
describe.skipIf(!enabled)('PIX onboarding - isolated PostgreSQL, mocked Asaas',()=>{
 beforeAll(async()=>{
   admin=new Pool(options());await check(admin);await admin.query(`CREATE SCHEMA ${schema}`);created=true;
   db.pool=new Pool({...options(),max:6,options:`-c search_path=${schema} -c timezone=America/Fortaleza`});await check(pool(),schema);
   await pool().query(`CREATE TABLE users(id uuid PRIMARY KEY,role varchar,name varchar,email varchar,cpf varchar,asaas_customer_id varchar,updated_at timestamptz DEFAULT NOW());
     CREATE TABLE plans(id uuid PRIMARY KEY,name varchar,monthly_price numeric(10,2),is_active boolean,max_restaurants integer);
     CREATE TABLE restaurants(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),name varchar,slug varchar,description varchar,logo_url varchar,whatsapp varchar,phone varchar,address varchar,opening_hours varchar,status varchar DEFAULT 'ACTIVE',billing_blocked_at timestamptz,admin_blocked_at timestamptz,created_at timestamptz DEFAULT NOW(),updated_at timestamptz DEFAULT NOW());
     CREATE TABLE subscriptions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),status varchar,plan_name varchar,monthly_price numeric(10,2),started_at date,next_billing_date date,asaas_subscription_id varchar,created_at timestamptz DEFAULT NOW(),updated_at timestamptz DEFAULT NOW());
     CREATE UNIQUE INDEX sub_owner ON subscriptions(owner_user_id) WHERE status<>'CANCELED';
     CREATE TABLE payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),subscription_id uuid REFERENCES subscriptions(id),amount numeric(10,2),due_date date,status varchar,paid_at timestamptz,gateway_provider varchar,gateway_payment_id varchar,gateway_response jsonb,gateway_invoice_url varchar,gateway_status varchar,gateway_created_at timestamptz,gateway_updated_at timestamptz,updated_at timestamptz DEFAULT NOW());
     CREATE UNIQUE INDEX pay_month ON payments(subscription_id,EXTRACT(YEAR FROM due_date),EXTRACT(MONTH FROM due_date)) WHERE status<>'CANCELED';
     CREATE UNIQUE INDEX pay_gateway ON payments(gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;
     CREATE TABLE asaas_webhook_events(event_id varchar PRIMARY KEY,processed_at timestamptz);
     CREATE TABLE asaas_checkout_sessions(id uuid DEFAULT gen_random_uuid(),owner_user_id uuid,subscription_id uuid,plan_id uuid,status varchar,asaas_subscription_id varchar,asaas_checkout_id varchar,asaas_customer_id varchar,created_at timestamptz DEFAULT NOW());`);
   console.log(`[PIX PG TEST] local database=${database}; isolated schema=${schema}`);
 },20000);
 afterAll(async()=>{for(const [key,value] of saved){if(value===undefined)delete process.env[key];else process.env[key]=value;}try{if(db.pool)await db.pool.end();}finally{try{if(created&&admin){await check(admin);await admin.query(`DROP SCHEMA ${schema} CASCADE`);console.log(`[PIX PG TEST] isolated schema removed: ${schema}`);}}finally{if(admin)await admin.end();}}},20000);
 beforeEach(async()=>{
   await pool().query('TRUNCATE payments,subscriptions,restaurants,users,plans,asaas_checkout_sessions,asaas_webhook_events');
   input={ownerUserId:randomUUID(),restaurantId:randomUUID(),planId:randomUUID()};
   Object.assign(process.env,{ASAAS_ENV:'sandbox',ASAAS_PIX_MONTHLY_CREATION_ENABLED:'true',ASAAS_PIX_MONTHLY_RENEWAL_ENABLED:'true',ASAAS_PIX_MONTHLY_ACCESS_ENABLED:'true',ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED:'true',ASAAS_PIX_MONTHLY_POLLING_ENABLED:'true',ASAAS_PIX_MONTHLY_RECOVERY_ENABLED:'true',ASAAS_PIX_MONTHLY_ONBOARDING_OWNER_ID:input.ownerUserId,DB_HOST:'localhost'});
   await pool().query("INSERT INTO users(id,role,name,email,cpf) VALUES($1,'RESTAURANT_OWNER','Teste','teste@example.invalid',$2)",[input.ownerUserId,cpf]);
   await pool().query("INSERT INTO restaurants(id,owner_user_id,name,slug) VALUES($1,$2,'Teste','teste')",[input.restaurantId,input.ownerUserId]);
   await pool().query("INSERT INTO plans VALUES($1,'TEST',5.00,true,2)",[input.planId]);
   charge=undefined;remote.request.mockReset();mockedAsaas();
 });
 it('contrata com CPF do titular, preco do banco, reserva e QR sem ativar',async()=>{
   const result=await startOwnerPixCheckout(input);expect(result).toMatchObject({status:'PENDING',amount:'5.00',qr_code:{payload:'PIX-TEST'}});
   const rows=await state();expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({status:'PENDING',gateway_payment_id:'pay_pix_test',asaas_customer_id:customer,gateway_response:{origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',initialPlanId:input.planId}});
   expect(posts('/customers')).toHaveLength(1);expect(posts('/customers')[0]?.[1]?.body).toMatchObject({cpfCnpj:cpf,externalReference:input.ownerUserId});expect(posts('/payments')).toHaveLength(1);
 });
 it('reutiliza primeira cobranca e QR sem outro POST',async()=>{const first=await startOwnerPixCheckout(input);expect(await startOwnerPixCheckout(input)).toMatchObject({payment_id:first.payment_id});expect(await getOwnerCurrentPixPayment(input.ownerUserId)).toMatchObject({payment_id:first.payment_id});expect(posts('/customers')).toHaveLength(1);expect(posts('/payments')).toHaveLength(1);});
 it('rejeita CPF invalido antes de gravar ou chamar Asaas',async()=>{await pool().query("UPDATE users SET cpf='11111111111'");await expect(startOwnerPixCheckout(input)).rejects.toThrow();expect(await state()).toHaveLength(0);expect(remote.request).not.toHaveBeenCalled();});
 it('recusa restaurante de outro dono e plano inativo',async()=>{await expect(startOwnerPixCheckout({...input,restaurantId:randomUUID()})).rejects.toThrow();await pool().query('UPDATE plans SET is_active=false');await expect(startOwnerPixCheckout(input)).rejects.toThrow();expect(await state()).toHaveLength(0);expect(remote.request).not.toHaveBeenCalled();});
 it('recusa checkout de cartao pendente ou ambiguo',async()=>{for(const status of ['CREATING','PENDING','PAID','EXPIRED']){await pool().query('DELETE FROM asaas_checkout_sessions');await pool().query('INSERT INTO asaas_checkout_sessions(owner_user_id,status) VALUES($1,$2)',[input.ownerUserId,status]);await expect(startOwnerPixCheckout(input)).rejects.toThrow();}expect(await state()).toHaveLength(0);expect(remote.request).not.toHaveBeenCalled();});
 it('nao repete criacao de cliente apos timeout',async()=>{remote.request.mockRejectedValueOnce(new Error('timeout'));await expect(startOwnerPixCheckout(input)).rejects.toThrow('timeout');await expect(startOwnerPixCheckout(input)).rejects.toThrow('ja solicitada');expect(posts('/customers')).toHaveLength(1);expect(posts('/payments')).toHaveLength(0);expect((await state())[0]?.gateway_response).toHaveProperty('customerCreationRequestedAt');});
 it('nao repete POST de cobranca apos timeout',async()=>{await pool().query('UPDATE users SET asaas_customer_id=$1',[customer]);const original=remote.request.getMockImplementation()!;remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{if(path==='/payments'&&opts?.method==='POST')throw new Error('timeout payment');return original(path,opts);});await expect(startOwnerPixCheckout(input)).rejects.toThrow('timeout payment');expect(await startOwnerPixCheckout(input)).toMatchObject({status:'REVIEW',qr_code:null});expect(posts('/payments')).toHaveLength(1);expect((await state())[0]?.gateway_response.stage).toBe('REQUESTED');});
 it('recusa cliente existente com CPF ou referencia divergente',async()=>{await pool().query('UPDATE users SET asaas_customer_id=$1',[customer]);remote.request.mockResolvedValueOnce({id:customer,cpfCnpj:cpf,externalReference:randomUUID()});await expect(startOwnerPixCheckout(input)).rejects.toThrow('nao corresponde');expect(posts('/payments')).toHaveLength(0);});
 it('nao entrega QR quando remoto pago, estornado ou divergente',async()=>{await startOwnerPixCheckout(input);charge={...charge,status:'RECEIVED'};expect(await getOwnerCurrentPixPayment(input.ownerUserId)).toMatchObject({status:'AWAITING_CONFIRMATION',qr_code:null});charge={...charge,status:'REFUNDED'};expect(await getOwnerCurrentPixPayment(input.ownerUserId)).toMatchObject({status:'REVIEW',qr_code:null});charge={...charge,status:'PENDING',value:6};await expect(getOwnerCurrentPixPayment(input.ownerUserId)).rejects.toThrow('divergente');});
 it('serializa contratacoes concorrentes do piloto pelo lock compartilhado',async()=>{let release!:()=>void,entered!:()=>void;const barrier=new Promise<void>(r=>{release=r;});const ready=new Promise<void>(r=>{entered=r;});const holder=withPixPilotOwnerLock(input.ownerUserId,async()=>{entered();await barrier;});await ready;try{await expect(startOwnerPixCheckout(input)).rejects.toThrow('Outra contratacao');}finally{release();await holder;}expect(await startOwnerPixCheckout(input)).toMatchObject({status:'PENDING'});expect(posts('/payments')).toHaveLength(1);});
 it('restaurante adicional exige periodo PIX aplicado e respeita limite dentro do owner lock',async()=>{const first=await startOwnerPixCheckout(input);const extra={owner_user_id:input.ownerUserId,name:'Extra',slug:'extra'};await expect(createRestaurant(extra)).rejects.toThrow();await pool().query("UPDATE payments SET status='PAID',paid_at=NOW() WHERE id=$1",[first.payment_id]);expect(await applyAsaasPixMonthlyRenewal(first.payment_id)).toMatchObject({decision:'APPLIED'});expect(await createRestaurant(extra)).toMatchObject({name:'Extra'});await expect(createRestaurant({...extra,slug:'terceiro'})).rejects.toThrow();});
 it('protege Production, flag desligada e conta fora do piloto',async()=>{await expect(startOwnerPixCheckout({...input,ownerUserId:randomUUID()})).rejects.toThrow('indisponivel');process.env.ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED='false';await expect(startOwnerPixCheckout(input)).rejects.toThrow('indisponivel');process.env.ASAAS_PIX_MONTHLY_ONBOARDING_ENABLED='true';process.env.ASAAS_ENV='production';await expect(startOwnerPixCheckout(input)).rejects.toThrow('indisponivel');expect(remote.request).not.toHaveBeenCalled();expect(await state()).toHaveLength(0);});

 it('cancela apenas o PIX inicial, preserva histórico, é idempotente e permite nova contratação',async()=>{
   const first=await startOwnerPixCheckout(input);
   expect(first.can_cancel).toBe(true);
   expect(await cancel(first.payment_id)).toMatchObject({status:'CANCELED',payment_id:first.payment_id});
   expect((await state())[0]).toMatchObject({status:'CANCELED',payment_status:'CANCELED',gateway_payment_id:'pay_pix_test',gateway_response:{origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',initialPlanId:input.planId,pixCancellationConfirmedAt:expect.any(String)}});
   expect(await cancel(first.payment_id)).toMatchObject({status:'CANCELED'});
   expect(deletes()).toHaveLength(1);
   expect((await pool().query("SELECT status FROM restaurants WHERE id=$1",[input.restaurantId])).rows[0]?.status).toBe('ACTIVE');
   const second=await startOwnerPixCheckout(input);
   expect(second.payment_id).not.toBe(first.payment_id);
   expect(posts('/payments')).toHaveLength(2);expect(posts('/customers')).toHaveLength(1);
   expect((await state()).map(row=>row.status).sort()).toEqual(['CANCELED','PENDING']);
 });
 it('recusa remoto pago, em revisão ou divergente sem DELETE',async()=>{
   const first=await startOwnerPixCheckout(input);
   const original=charge!;
   for(const patch of [{status:'RECEIVED'},{status:'REFUNDED'},{paymentDate:'2026-12-16'},{value:6},{customer:'cus_other'},{subscription:'sub_else'}]){
     charge={...original,...patch};
     await expect(cancel(first.payment_id)).rejects.toThrow();
   }
   expect(deletes()).toHaveLength(0);
   expect((await state())[0]?.status).toBe('PENDING');
 });
 it('não cancela assinatura ativa nem pagamento local PAID',async()=>{
   const first=await startOwnerPixCheckout(input);
   await pool().query("UPDATE payments SET status='PAID',paid_at=NOW() WHERE id=$1",[first.payment_id]);
   await expect(cancel(first.payment_id)).rejects.toThrow();
   await pool().query("UPDATE payments SET status='PENDING',paid_at=NULL WHERE id=$1",[first.payment_id]);
   await pool().query("UPDATE subscriptions SET status='ACTIVE' WHERE id=$1",[first.subscription_id]);
   await expect(cancel(first.payment_id)).rejects.toThrow();
   expect(deletes()).toHaveLength(0);
   expect((await state())[0]?.status).toBe('ACTIVE');
 });
 it('timeout depois de excluir: não oferece QR e recupera com GET sem outro DELETE',async()=>{
   const first=await startOwnerPixCheckout(input);
   const original=remote.request.getMockImplementation()!;
   remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{
     if(opts?.method==='DELETE'){charge={...charge,deleted:true};throw new Error('timeout DELETE');}
     return original(path,opts);
   });
   await expect(cancel(first.payment_id)).rejects.toThrow('timeout DELETE');
   expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING',gateway_response:{pixCancellationRequestedAt:expect.any(String)}});
   expect(await getOwnerCurrentPixPayment(input.ownerUserId)).toMatchObject({status:'REVIEW',can_cancel:true,qr_code:null});
   remote.request.mockImplementation(original);
   expect(await cancel(first.payment_id)).toMatchObject({status:'CANCELED'});
   expect(deletes()).toHaveLength(1);
 });
 it('não libera planos apenas com resposta DELETE sem prova da remoção',async()=>{
   const first=await startOwnerPixCheckout(input);
   const original=remote.request.getMockImplementation()!;
   remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{
     if(opts?.method==='DELETE')return {id:charge?.id,deleted:true};
     return original(path,opts);
   });
   await expect(cancel(first.payment_id)).rejects.toThrow('ainda não confirmou');
   expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING'});
   expect(await getOwnerCurrentPixPayment(input.ownerUserId)).toMatchObject({status:'REVIEW',can_cancel:true,qr_code:null});
   expect(posts('/payments')).toHaveLength(1);
 });
 it('revalida estado sob lock e não sobrescreve pagamento confirmado durante DELETE',async()=>{
   const first=await startOwnerPixCheckout(input);
   const original=remote.request.getMockImplementation()!;
   remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{
     if(opts?.method==='DELETE'){
       const result=await original(path,opts);
       await pool().query("UPDATE payments SET status='PAID',paid_at=NOW() WHERE id=$1",[first.payment_id]);
       return result;
     }
     return original(path,opts);
   });
   await expect(cancel(first.payment_id)).rejects.toThrow();
   expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PAID'});
 });
 it('webhook de remoção anterior ao cancelamento ainda permite concluir e não ressuscita cobrança cancelada',async()=>{
   const first=await startOwnerPixCheckout(input);
   charge={...charge,deleted:true,status:'PENDING'};
   await pool().query("INSERT INTO asaas_webhook_events(event_id) VALUES('removed'),('late')");
   expect(await syncAsaasPixMonthlyWebhook('removed','pay_pix_test')).toMatchObject({decision:'PROCESSED',status:'CANCELED'});
   expect(await getOwnerCurrentPixPayment(input.ownerUserId)).toMatchObject({status:'REVIEW',can_cancel:true,qr_code:null});
   expect(await cancel(first.payment_id)).toMatchObject({status:'CANCELED'});
   expect(deletes()).toHaveLength(0);
   charge={...charge,deleted:false,status:'PENDING'};
   expect(await syncAsaasPixMonthlyWebhook('late','pay_pix_test')).toMatchObject({decision:'REVIEW'});
   expect((await state())[0]).toMatchObject({status:'CANCELED',payment_status:'CANCELED'});
 });
 it('rollback se segunda gravação falhar, recupera cancelamento remoto em nova tentativa',async()=>{
   const first=await startOwnerPixCheckout(input);
   await pool().query("ALTER TABLE subscriptions ADD CONSTRAINT reject_cancel CHECK (status<>'CANCELED')");
   try{
     await expect(cancel(first.payment_id)).rejects.toThrow();
     expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING',gateway_response:{pixCancellationRequestedAt:expect.any(String)}});
   }finally{await pool().query("ALTER TABLE subscriptions DROP CONSTRAINT reject_cancel");}
   expect(await cancel(first.payment_id)).toMatchObject({status:'CANCELED'});
   expect(deletes()).toHaveLength(1);
 });
 it('recusa conta não autorizada, Production e ID de cobrança diferente',async()=>{
   const first=await startOwnerPixCheckout(input);
   await expect(cancelOwnerInitialPixCheckout(randomUUID(),first.payment_id)).rejects.toThrow();
   await expect(cancel(randomUUID())).rejects.toThrow();
   process.env.ASAAS_ENV='production';
   await expect(cancel(first.payment_id)).rejects.toThrow();
   expect(deletes()).toHaveLength(0);
 });
 it('impede cancelamento concorrente à contratação pela mesma trava',async()=>{
   const first=await startOwnerPixCheckout(input);
   let release!:()=>void,entered!:()=>void;
   const barrier=new Promise<void>(r=>{release=r;});const ready=new Promise<void>(r=>{entered=r;});
   const holder=withPixPilotOwnerLock(input.ownerUserId,async()=>{entered();await barrier;});
   await ready;try{await expect(cancel(first.payment_id)).rejects.toThrow('Outra contratacao');}finally{release();await holder;}
   expect(deletes()).toHaveLength(0);
   expect(await cancel(first.payment_id)).toMatchObject({status:'CANCELED'});
 });

 it('concilia PIX recebido sem webhook, aplica uma vez e reativa apenas bloqueio financeiro',async()=>{
   const first=await startOwnerPixCheckout(input);
   await pool().query("UPDATE restaurants SET status='BLOCKED',billing_blocked_at=NOW() WHERE id=$1",[input.restaurantId]);
   charge={...charge,status:'RECEIVED'};
   const result=await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id);
   expect(result).toMatchObject({decision:'ACTIVE',renewal:'APPLIED',access:'ACTIVE'});
   const before=(await state())[0];
   expect(before).toMatchObject({status:'ACTIVE',payment_status:'PAID',gateway_response:{pixRenewalAppliedAt:expect.any(String)}});
   expect((await pool().query('SELECT status,billing_blocked_at FROM restaurants WHERE id=$1',[input.restaurantId])).rows[0]).toMatchObject({status:'ACTIVE',billing_blocked_at:null});
   expect((await pool().query('SELECT count(*)::int AS n FROM asaas_webhook_events')).rows[0]?.n).toBe(0);
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'ACTIVE',renewal:'ALREADY_APPLIED'});
   expect((await state())[0]?.due).toBe(before?.due);
   expect(posts('/payments')).toHaveLength(1);
   expect(deletes()).toHaveLength(0);
 });
 it('polling automático recupera somente a competência do piloto, preservando bloqueio administrativo',async()=>{
   const first=await startOwnerPixCheckout(input);
   await pool().query("UPDATE restaurants SET status='BLOCKED',billing_blocked_at=NOW(),admin_blocked_at=NOW() WHERE id=$1",[input.restaurantId]);
   charge={...charge,status:'CONFIRMED'};
   expect(await recoverAsaasPixMonthlyPaymentByPolling()).toMatchObject({decision:'ACTIVE',paymentId:first.payment_id});
   expect((await pool().query('SELECT status,billing_blocked_at,admin_blocked_at FROM restaurants')).rows[0]).toMatchObject({status:'BLOCKED',billing_blocked_at:null,admin_blocked_at:expect.any(Date)});
   expect(await recoverAsaasPixMonthlyPaymentByPolling()).toMatchObject({decision:'DEFERRED'});
 });
 it('polling não altera pendente, estornado, removido ou divergente',async()=>{
   const first=await startOwnerPixCheckout(input);
   const original=charge!;
   for(const patch of [{status:'PENDING'},{status:'REFUNDED'},{status:'RECEIVED',deleted:true},{status:'RECEIVED',value:6},{status:'RECEIVED',externalReference:randomUUID()},{status:'RECEIVED',customer:'cus_other'},{status:'RECEIVED',installment:'ins_other'}]){
     charge={...original,...patch};
     expect((await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).decision).toMatch(/DEFERRED|REVIEW/);
     expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING'});
   }
   expect(posts('/payments')).toHaveLength(1);
 });
 it('polling não reativa cancelamento nem checkout de cartão conflitante',async()=>{
   const first=await startOwnerPixCheckout(input);
   charge={...charge,status:'RECEIVED'};
   await pool().query("INSERT INTO asaas_checkout_sessions(owner_user_id,status) VALUES($1,'PENDING')",[input.ownerUserId]);
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'REVIEW'});
   await pool().query('DELETE FROM asaas_checkout_sessions');
   await pool().query("UPDATE payments SET gateway_response=gateway_response || jsonb_build_object('pixCancellationRequestedAt',NOW()::text) WHERE id=$1",[first.payment_id]);
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'REVIEW'});
   expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING'});
 });
 it('polling revalida o valor local depois de GET',async()=>{
   const first=await startOwnerPixCheckout(input);
   charge={...charge,status:'CONFIRMED'};
   const original=remote.request.getMockImplementation()!;
   remote.request.mockImplementation(async(path:string,opts?:{method?:string;body?:Record<string,unknown>})=>{
     const result=await original(path,opts);
     if(path==='/payments/pay_pix_test')await pool().query('UPDATE payments SET amount=6 WHERE id=$1',[first.payment_id]);
     return result;
   });
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'REVIEW'});
   expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING'});
 });
 it('polling recupera PAID sem marcador após falha de renovação sem dobrar competência',async()=>{
   const first=await startOwnerPixCheckout(input);
   charge={...charge,status:'RECEIVED'};
   await pool().query("ALTER TABLE subscriptions ADD CONSTRAINT reject_active CHECK (status<>'ACTIVE')");
   try{
     await expect(reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).rejects.toThrow();
     expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PAID'});
     expect((await state())[0]?.gateway_response.pixRenewalAppliedAt).toBeUndefined();
   }finally{await pool().query('ALTER TABLE subscriptions DROP CONSTRAINT reject_active');}
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'ACTIVE',renewal:'APPLIED'});
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'ACTIVE',renewal:'ALREADY_APPLIED'});
 });
 it('polling recusa Production, flag desligada, outro owner e pagamento inválido',async()=>{
   const first=await startOwnerPixCheckout(input);
   charge={...charge,status:'RECEIVED'};
   remote.request.mockClear();
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(randomUUID(),first.payment_id)).toMatchObject({decision:'DEFERRED'});
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,'bad')).toMatchObject({decision:'REVIEW'});
   process.env.ASAAS_PIX_MONTHLY_POLLING_ENABLED='false';
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'DEFERRED'});
   process.env.ASAAS_PIX_MONTHLY_POLLING_ENABLED='true';
   process.env.ASAAS_ENV='production';
   expect(await reconcileAsaasPixMonthlyPaymentByPolling(input.ownerUserId,first.payment_id)).toMatchObject({decision:'DEFERRED'});
   expect(remote.request).not.toHaveBeenCalled();
   expect((await state())[0]).toMatchObject({status:'PENDING',payment_status:'PENDING'});
 });

 it('histórico do proprietário oculta cancelamento sem pagamento e preserva evidência financeira',async()=>{
   const first=await startOwnerPixCheckout(input);
   const visible=async()=>Number((await pool().query(`SELECT count(*) AS n FROM payments p
     WHERE p.owner_user_id=$1 AND ${OWNER_PAYMENT_VISIBLE_SQL}`,[input.ownerUserId])).rows[0]?.n);
   expect(await visible()).toBe(1);
   await cancel(first.payment_id);
   expect(await visible()).toBe(0);
   expect((await state())[0]).toMatchObject({status:'CANCELED',payment_status:'CANCELED'});
   const second=await startOwnerPixCheckout(input);
   expect(await visible()).toBe(1);
   const cases=[
     {local:'CANCELED',remote:'DELETED',paid:false,visible:0},
     {local:'CANCELLED',remote:null,paid:false,visible:0},
     {local:'CANCELED',remote:'REFUNDED',paid:false,visible:1},
     {local:'CANCELED',remote:'PARTIALLY_REFUNDED',paid:false,visible:1},
     {local:'CANCELED',remote:'CONFIRMED',paid:false,visible:1},
     {local:'CANCELED',remote:'DELETED',paid:true,visible:1},
     {local:'CANCELED',remote:'UNKNOWN',paid:false,visible:1},
     {local:'PAID',remote:'RECEIVED',paid:true,visible:1},
     {local:'OVERDUE',remote:'OVERDUE',paid:false,visible:1},
   ];
   for(const c of cases){
     await pool().query(`UPDATE payments SET status=$2,gateway_status=$3,
       paid_at=CASE WHEN $4::boolean THEN NOW() ELSE NULL END WHERE id=$1`,
       [second.payment_id,c.local,c.remote,c.paid]);
     expect(await visible()).toBe(c.visible);
   }
   expect((await state())).toHaveLength(2);
 });
});
