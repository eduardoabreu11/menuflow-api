import {recordPaymentMethodWebhook,closeProvenMethodPaymentReceipts} from '../services/asaas/asaasPaymentMethodAutomation.js';
import {getPaymentMethodPanel,performPanelAction,recoverPaymentMethodChangeOnce} from '../services/asaas/asaasPaymentMethodPanel.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
import { requestPaymentMethodChange,reservePaymentMethodExecution } from '../services/asaas/asaasPaymentMethodChangeIntent.js';
import { startPixToCardCheckout,reconcilePixToCardCheckout,recoverRejectedPixToCardCheckout,CheckoutPostRejected } from '../services/asaas/asaasPixToCardCheckout.js';
import { cancelScheduledCard, finalizeScheduledCardReturn } from '../services/asaas/asaasScheduledCardCancellation.js';
import type { GatewayGet } from '../services/asaas/asaasPaymentMethodChangeEvidence.js';

const enabled=process.env.RUN_SERVIU_PIX_PG_INTEGRATION==='1';
const schema='payment_change_test_'+randomUUID().replace(/-/g,'');
const keys=['ASAAS_ENV','ASAAS_BASE_URL','ASAAS_PAYMENT_METHOD_CHANGE_ENABLED','ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID','DB_HOST'] as const;
const previous=keys.map(k=>[k,process.env[k]] as const);
let admin:Pool|undefined,db:Pool,created=false;
const opts=()=>{
  if(!process.env.PGPASSWORD)throw new Error('PGPASSWORD required');
  return {host:'localhost',port:5432,user:'postgres',database:'serviu_access_test',password:process.env.PGPASSWORD,ssl:false,connectionTimeoutMillis:5000,statement_timeout:10000};
};
async function check(p:Pool,expected?:string){
  const d=(await p.query<{db:string;addr:string;schema_name:string}>('SELECT current_database() AS db,host(inet_server_addr()) AS addr,current_schema() AS schema_name')).rows[0];
  if(!d||d.db!=='serviu_access_test'||!['127.0.0.1','::1'].includes(d.addr)||(expected&&d.schema_name!==expected))throw new Error('Unsafe test database');
}
const callback='https://serviu.example';
const checkoutId='checkout_test_0123',remoteId='sub_test_card',payId='pay_test_card';
const checkoutUrl='https://sandbox.asaas.com/checkoutSession/show/'+checkoutId;
let f:{ownerId:string;subscription:string;prior:string;restaurant:string;plan:string;due:string;previousDue:string;nextDue:string;today:string;customer:string;intentId:string};
let card:Record<string,unknown>|null,subs:Record<string,unknown>[],extra:Record<string,unknown>[],priorOverride:Record<string,unknown>;
let checkoutFilterEmpty=false,deletedSubs:Record<string,unknown>[]=[],otherLinked:Record<string,unknown>[]=[],deletedProofMissing=false;
let hook:((path:string)=>Promise<void>)|undefined;
let customerOverride:Record<string,unknown>;
const rejectedFields=['phone','address','addressNumber','postalCode','province','city'];
const recoveryProof=(id:string)=>({checkoutLocalId:id,customerId:f.customer,http:400 as const,code:'invalid_object' as const,fields:rejectedFields});

const get:GatewayGet=async<T>(path:string):Promise<T>=>{
  if(hook)await hook(path);
  if(path==='/customers/'+f.customer)return {id:f.customer,phone:'1138000000',email:'teste@example.com',address:'Rua Teste',addressNumber:'10',postalCode:'01001000',province:'Teste',city:3550308,...customerOverride} as unknown as T;
  if(path==='/payments/pay_prior')return {id:'pay_prior',customer:f.customer,dueDate:f.previousDue,value:5,status:'RECEIVED',billingType:'PIX',externalReference:f.prior,...priorOverride} as unknown as T;
  if(path==='/payments/'+payId)return card as unknown as T;
  if(path==='/payments/pay_open_pix')return extra.find(q=>q.id==='pay_open_pix') as unknown as T;
  if(path==='/subscriptions/'+remoteId)return (subs[0]??deletedSubs[0]) as unknown as T;
  if(path.startsWith('/subscriptions/'+remoteId+'/payments?'))return {data:[...(card?[card]:[]),...otherLinked],hasMore:false} as unknown as T;
  if(path.startsWith('/subscriptions?'))return {data:path.includes('deletedOnly=true')?(deletedProofMissing?[]:deletedSubs):subs,hasMore:false} as unknown as T;
  if(path.startsWith('/payments?'))return {data:path.includes('checkoutSession=')?(card&&!checkoutFilterEmpty?[card]:[]):[...(card?[card]:[]),...extra],hasMore:false} as unknown as T;
  throw new Error('GET inesperado '+path);
};
const post=vi.fn(async(_path:string,_body:unknown)=>({id:checkoutId,link:checkoutUrl}));
const remove=vi.fn(async(_path:string)=>{
  if(card)card={...card,deleted:true};
  deletedSubs=subs.map(q=>({...q,status:'INACTIVE',deleted:true}));subs=[];
  return {id:remoteId,deleted:true};
});
const input=()=>({ownerId:f.ownerId,intentId:f.intentId,expectedDue:f.due});
const start=()=>startPixToCardCheckout(db,input(),get,post,callback);
const reconcile=()=>reconcilePixToCardCheckout(db,input(),get);
const undo=(action:'preview'|'cancel'|'reconcile'='cancel')=>cancelScheduledCard(db,input(),action,get,remove);
async function scheduled(){await start();setCard('PENDING');expect(await reconcile()).toMatchObject({decision:'CARD_SCHEDULED'});}
async function cardLocal(){return (await db.query('SELECT status,paid_at,gateway_status,gateway_response FROM payments WHERE gateway_payment_id=$1',[payId])).rows[0];}
async function status(){return (await db.query<{status:string}>('SELECT status FROM asaas_payment_method_changes WHERE id=$1',[f.intentId])).rows[0]!.status;}
async function sub(){return (await db.query('SELECT id,status,asaas_subscription_id,next_billing_date::text FROM subscriptions WHERE id=$1',[f.subscription])).rows[0]!;}
async function checkout(){return (await db.query('SELECT * FROM asaas_checkout_sessions')).rows[0];}
async function countPayments(){return (await db.query('SELECT id FROM payments')).rowCount;}
function setCard(status='CONFIRMED',overrides:Record<string,unknown>={}){
  card={id:payId,checkoutSession:checkoutId,subscription:remoteId,customer:f.customer,billingType:'CREDIT_CARD',value:5,
    dueDate:f.due,status,paymentDate:['CONFIRMED','RECEIVED'].includes(status)?f.today:null,...overrides};
  subs=[{id:remoteId,customer:f.customer,billingType:'CREDIT_CARD',cycle:'MONTHLY',value:5,status:'ACTIVE',nextDueDate:f.nextDue}];
}
describe.skipIf(!enabled)('PIX para cartao - checkout e conciliacao, PostgreSQL isolado + Asaas mockado',()=>{
  beforeAll(async()=>{
    admin=new Pool(opts());await check(admin);await admin.query('CREATE SCHEMA '+schema);created=true;
    db=new Pool({...opts(),max:8,options:'-c search_path='+schema+' -c timezone=America/Fortaleza'});await check(db,schema);
    await db.query(`CREATE TABLE users(id uuid PRIMARY KEY,role text,asaas_customer_id text);
      CREATE TABLE restaurants(id uuid PRIMARY KEY,owner_user_id uuid REFERENCES users(id),status text);
      CREATE TABLE plans(id uuid PRIMARY KEY,name text,monthly_price numeric(10,2),is_active boolean);
      CREATE TABLE subscriptions(id uuid PRIMARY KEY,owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),plan_name text,status text,billing_pause_state text,next_billing_date date,monthly_price numeric(10,2),asaas_subscription_id text,updated_at timestamptz DEFAULT NOW());
      CREATE TABLE payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),subscription_id uuid REFERENCES subscriptions(id),amount numeric(10,2),due_date date,status text,paid_at timestamptz,gateway_provider text,gateway_payment_id text UNIQUE,gateway_status text,gateway_response jsonb,gateway_created_at timestamptz,gateway_updated_at timestamptz);
      CREATE UNIQUE INDEX pay_month ON payments(subscription_id,date_trunc('month',due_date::timestamp)) WHERE status<>'CANCELED';
      CREATE TABLE asaas_checkout_sessions(id uuid PRIMARY KEY,owner_user_id uuid REFERENCES users(id),restaurant_id uuid REFERENCES restaurants(id),plan_id uuid REFERENCES plans(id),subscription_id uuid REFERENCES subscriptions(id),amount numeric(10,2),status text,asaas_checkout_id text UNIQUE,asaas_subscription_id text,asaas_customer_id text,checkout_url text,expires_at timestamptz,updated_at timestamptz DEFAULT NOW());
      CREATE TABLE asaas_webhook_events(event_id text PRIMARY KEY DEFAULT gen_random_uuid()::text,event_name text,payload jsonb,processed_at timestamptz);`);
    await db.query(readFileSync(new URL('../database/migrations/024_asaas_payment_method_changes.sql',import.meta.url),'utf8'));
    console.log('[PIX TO CARD PG] isolated schema='+schema);
  },20000);
  beforeEach(async()=>{
    await db.query('TRUNCATE asaas_payment_method_changes,asaas_webhook_events,asaas_checkout_sessions,payments,subscriptions,restaurants,plans,users');
    const ownerId=randomUUID(),subscription=randomUUID(),prior=randomUUID(),restaurant=randomUUID(),plan=randomUUID(),customer='cus_test_'+ownerId.replace(/-/g,'');
    const d=(await db.query<{due:string;previous_due:string;next_due:string;today:string}>(`WITH a AS (SELECT (NOW() AT TIME ZONE 'America/Fortaleza')::date AS today),
      b AS (SELECT today,(today+INTERVAL '1 month')::date AS due FROM a)
      SELECT due::text AS due,today::text AS previous_due,(due+INTERVAL '1 month')::date::text AS next_due,today::text AS today FROM b`)).rows[0]!;
    f={ownerId,subscription,prior,restaurant,plan,due:d.due,previousDue:d.previous_due,nextDue:d.next_due,today:d.today,customer,intentId:''};
    Object.assign(process.env,{ASAAS_ENV:'sandbox',ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3',ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true',ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID:ownerId,DB_HOST:'localhost'});
    card=null;subs=[];extra=[];checkoutFilterEmpty=false;deletedSubs=[];otherLinked=[];deletedProofMissing=false;remove.mockReset();remove.mockImplementation(async(_path:string)=>{
      if(card)card={...card,deleted:true};deletedSubs=subs.map(q=>({...q,status:'INACTIVE',deleted:true}));subs=[];return {id:remoteId,deleted:true};
    });priorOverride={};customerOverride={};hook=undefined;post.mockReset();post.mockResolvedValue({id:checkoutId,link:checkoutUrl});
    await db.query("INSERT INTO users VALUES($1,'RESTAURANT_OWNER',$2)",[ownerId,customer]);
    await db.query("INSERT INTO restaurants VALUES($1,$2,'ACTIVE')",[restaurant,ownerId]);
    await db.query("INSERT INTO plans VALUES($1,'TEST',5,true)",[plan]);
    await db.query("INSERT INTO subscriptions(id,owner_user_id,restaurant_id,plan_name,status,billing_pause_state,next_billing_date,monthly_price) VALUES($1,$2,$3,'TEST','ACTIVE','RUNNING',$4,5)",[subscription,ownerId,restaurant,f.due]);
    await db.query("INSERT INTO payments(id,owner_user_id,restaurant_id,subscription_id,amount,due_date,status,paid_at,gateway_provider,gateway_payment_id,gateway_status,gateway_response) VALUES($1,$2,$3,$4,5,$5,'PAID',NOW(),'ASAAS','pay_prior','RECEIVED',$6::jsonb)",[prior,ownerId,restaurant,subscription,f.previousDue,JSON.stringify({origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',pixRenewalAppliedAt:'test'})]);
    f.intentId=(await requestPaymentMethodChange(db,{ownerId,targetMethod:'CREDIT_CARD',expectedDue:f.due},get)).id;
  });
  afterAll(async()=>{
    for(const [k,v] of previous){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    try{if(db)await db.end();}
    finally{try{if(created&&admin){await check(admin);await admin.query('DROP SCHEMA '+schema+' CASCADE');console.log('[PIX TO CARD PG] isolated schema removed='+schema);}}finally{if(admin)await admin.end();}}
  },20000);
  const panelChoice=()=>({target:'CREDIT_CARD' as const,subscriptionId:f.subscription,due:f.due,amount:'5.00'});
  const panelGateway=()=>({get,post,remove,callbackUrl:callback});
  it('painel: recusa abertura antecipada, sem criar cobranca nem checkout',async()=>{
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({currentMethod:'PIX',change:{id:f.intentId,stage:'REQUESTED'}});
    await expect(performPanelAction(db,f.ownerId,{action:'preview',choice:panelChoice()},panelGateway())).rejects.toThrow();
    await expect(performPanelAction(db,f.ownerId,{action:'confirm',choice:panelChoice()},panelGateway())).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();expect(await countPayments()).toBe(1);
  });
  it('painel: sem fatura em D-11 ou antes, nao chama Asaas e nao abre checkout',async()=>{
    await performPanelAction(db,f.ownerId,{action:'cancel',intentId:f.intentId},panelGateway());
    const calls:string[]=[];hook=async path=>{calls.push(path);};
    expect(await getPaymentMethodPanel(db,f.ownerId,get)).toMatchObject({invoiceState:'NOT_OPEN',canChoose:false,change:null});
    await expect(performPanelAction(db,f.ownerId,{action:'confirm',choice:panelChoice()},panelGateway())).rejects.toThrow();
    expect(calls).toHaveLength(0);expect(post).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();
  });
  async function openInvoice(){
    await performPanelAction(db,f.ownerId,{action:'cancel',intentId:f.intentId},panelGateway());
    const d=(await db.query<{due:string;prior:string;next_due:string}>(`WITH a AS (SELECT ((NOW() AT TIME ZONE 'America/Fortaleza')::date+7-INTERVAL '1 month')::date AS prior),
      b AS (SELECT prior,(prior+INTERVAL '1 month')::date AS due FROM a) SELECT prior::text,due::text,(due+INTERVAL '1 month')::date::text AS next_due FROM b`)).rows[0]!;
    f.due=d.due;f.previousDue=d.prior;f.nextDue=d.next_due;
    await db.query('UPDATE subscriptions SET next_billing_date=$2::date WHERE id=$1',[f.subscription,f.due]);
    await db.query('UPDATE payments SET due_date=$2::date WHERE id=$1',[f.prior,f.previousDue]);
    expect(await getPaymentMethodPanel(db,f.ownerId,get)).toMatchObject({invoiceState:'NOT_OPEN',canChoose:false});
    const id=randomUUID();
    await db.query(`INSERT INTO payments(id,owner_user_id,restaurant_id,subscription_id,amount,due_date,status,gateway_provider,gateway_payment_id,gateway_status,gateway_response)
      VALUES($1,$2,$3,$4,5,$5::date,'PENDING','ASAAS','pay_open_pix','PENDING',$6::jsonb)`,
      [id,f.ownerId,f.restaurant,f.subscription,f.due,JSON.stringify({origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED'})]);
    extra=[{id:'pay_open_pix',customer:f.customer,dueDate:f.due,value:5,status:'PENDING',billingType:'PIX',externalReference:id,deleted:false}];
    remove.mockImplementation(async(path:string)=>{
      if(path==='/payments/pay_open_pix'){extra[0]={...extra[0],deleted:true};return {id:'pay_open_pix',deleted:true};}
      if(card)card={...card,deleted:true};deletedSubs=subs.map(q=>({...q,status:'INACTIVE',deleted:true}));subs=[];
      return {id:remoteId,deleted:true};
    });
    post.mockImplementation(async(path:string,_body:unknown)=>{
      if(path==='/payments/pay_open_pix/restore'){extra[0]={...extra[0],deleted:false};return {id:'pay_open_pix',link:checkoutUrl};}
      return {id:checkoutId,link:checkoutUrl};
    });
    return id;
  }
  async function confirmOpen(){
    const r=await performPanelAction(db,f.ownerId,{action:'confirm',choice:panelChoice()},panelGateway());
    const panel=await getPaymentMethodPanel(db,f.ownerId);
    f.intentId=panel.change?.id??f.intentId;
    return r;
  }
  const refreshOpen=()=>performPanelAction(db,f.ownerId,{action:'refresh',intentId:f.intentId},panelGateway());
  const cancelOpen=()=>performPanelAction(db,f.ownerId,{action:'cancel',intentId:f.intentId},panelGateway());
  async function originalPix(){return (await db.query("SELECT id,status,gateway_status,gateway_response FROM payments WHERE gateway_payment_id='pay_open_pix'")).rows[0];}
  async function terminalCheckout(event='CHECKOUT_CANCELED'){
    const s=await checkout();
    await db.query('INSERT INTO asaas_webhook_events(event_name,payload,processed_at) VALUES($1,$2,NOW())',[event,JSON.stringify({checkout:{id:checkoutId,externalReference:s.id,customer:f.customer}})]);
    await db.query("UPDATE asaas_checkout_sessions SET status=$1 WHERE id=$2",[event==='CHECKOUT_EXPIRED'?'EXPIRED':'CANCELED',s.id]);
  }
  async function receiveCheckout(event:string,id='evt_checkout'){
    const ch=(await db.query("SELECT * FROM asaas_checkout_sessions WHERE asaas_checkout_id=$1",[checkoutId])).rows[0]!;
    return recordPaymentMethodWebhook(db,f.ownerId,{id,event,checkout:{id:checkoutId,externalReference:ch.id,customer:f.customer}});
  }
  const recoverAuto=()=>recoverPaymentMethodChangeOnce(db,f.ownerId,panelGateway());
  it('automacao: REQUESTED nunca despacha nem consulta Asaas',async()=>{
    const calls:string[]=[];hook=async path=>{calls.push(path);};
    expect(await recoverAuto()).toEqual({decision:'IDLE'});
    expect(calls).toHaveLength(0);expect(post).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();
  });
  it('automacao: CHECKOUT_PAID permanece PENDING ate prova da baixa; mesma linha e recibo idempotente',async()=>{
    await openInvoice();const before=await sub();await confirmOpen();
    expect(await recoverAuto()).toMatchObject({decision:'WAIT_CHECKOUT_EVENT'});
    expect(await receiveCheckout('CHECKOUT_PAID')).toMatchObject({duplicate:false,pending_reconciliation:true});
    expect(await receiveCheckout('CHECKOUT_PAID')).toMatchObject({duplicate:true});
    expect(await checkout()).toMatchObject({status:'PENDING',asaas_subscription_id:null});
    expect(await recoverAuto()).toMatchObject({decision:'WAIT_PAYMENT'});
    expect(await sub()).toEqual(before);
    setCard('PENDING');
    expect(await recoverAuto()).toMatchObject({decision:'CARD_SCHEDULED'});
    const created=(await db.query("SELECT id FROM payments WHERE gateway_payment_id=$1",[payId])).rows[0]!;
    expect(await cardLocal()).toMatchObject({status:'PENDING',paid_at:null});
    expect(await sub()).toEqual(before);
    setCard('CONFIRMED');
    const payload={id:'evt_payment',event:'PAYMENT_CONFIRMED',payment:{...card}};
    expect(await recordPaymentMethodWebhook(db,f.ownerId,payload)).toMatchObject({payment_method_change:true});
    expect((await db.query("SELECT processed_at FROM asaas_webhook_events WHERE event_id='evt_payment'")).rows[0]).toEqual({processed_at:null});
    expect(await recoverAuto()).toMatchObject({decision:'APPLIED',nextDue:f.nextDue});
    expect((await db.query("SELECT id FROM payments WHERE gateway_payment_id=$1",[payId])).rows[0]).toEqual(created);
    expect(await cardLocal()).toMatchObject({status:'PAID'});
    expect(await sub()).toMatchObject({next_billing_date:f.nextDue,asaas_subscription_id:remoteId});
    expect(await closeProvenMethodPaymentReceipts(db,f.ownerId)).toBe(1);
    expect(await closeProvenMethodPaymentReceipts(db,f.ownerId)).toBe(0);
    expect(await recoverAuto()).toEqual({decision:'IDLE'});
    expect(await countPayments()).toBe(3);expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('automacao: evento terminal autenticado restaura o mesmo PIX sem cancelar novamente',async()=>{
    const id=await openInvoice();const before=await sub();await confirmOpen();
    expect(await receiveCheckout('CHECKOUT_CANCELED')).toMatchObject({payment_method_change:true});
    expect(await checkout()).toMatchObject({status:'PENDING'});
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({change:{stage:'RETURN_WAIT',checkoutUrl:null,canCancel:false}});
    expect(await recoverAuto()).toMatchObject({decision:'PIX_RETURNED'});
    expect(await originalPix()).toMatchObject({id,status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
    expect(await sub()).toEqual(before);
    expect(await recoverAuto()).toMatchObject({decision:'IDLE'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore']);
    expect(remove).toHaveBeenCalledTimes(1);
    // Late event cannot promote a canceled historical checkout.
    expect(await receiveCheckout('CHECKOUT_PAID','evt_late')).toMatchObject({payment_method_change:true});
    expect(await checkout()).toMatchObject({status:'CANCELED'});
  });
  it('automacao: expiracao e timeout de restore nao repetem POST',async()=>{
    await openInvoice();await confirmOpen();await receiveCheckout('CHECKOUT_EXPIRED');
    post.mockRejectedValueOnce(Error('timeout'));
    expect(await recoverAuto()).toMatchObject({decision:'REVIEW'});
    expect(await recoverAuto()).toMatchObject({decision:'REVIEW'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore']);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await originalPix()).toMatchObject({status:'CANCELED'});
  });
  it('automacao: GET inconclusivo preserva guarda e recupera depois sem novos POSTs',async()=>{
    await openInvoice();await confirmOpen();await receiveCheckout('CHECKOUT_PAID');
    setCard('CONFIRMED');hook=async path=>{if(path==='/payments/'+payId)throw Error('GET timeout');};
    expect(await recoverAuto()).toMatchObject({decision:'REVIEW'});
    expect(await originalPix()).toMatchObject({status:'CANCELED'});
    expect(await status()).toBe('REVIEW');
    hook=undefined;expect(await recoverAuto()).toMatchObject({decision:'APPLIED'});
    expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('automacao: evento pago concorrente impede restaurar PIX e exige prova financeira',async()=>{
    await openInvoice();await confirmOpen();await receiveCheckout('CHECKOUT_CANCELED','evt_terminal');
    await receiveCheckout('CHECKOUT_PAID','evt_paid');
    setCard('CONFIRMED');
    expect(await recoverAuto()).toMatchObject({decision:'APPLIED'});
    expect(await originalPix()).toMatchObject({status:'CANCELED'});
    expect(await cardLocal()).toMatchObject({status:'PAID'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts']);
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it('automacao: referencia divergente, outro owner e colisao de ID nao alteram checkout',async()=>{
    await openInvoice();await confirmOpen();const ch=await checkout();const snapshot=await sub();
    const bad={id:'evt_div',event:'CHECKOUT_PAID',checkout:{id:checkoutId,externalReference:randomUUID(),customer:f.customer}};
    await expect(recordPaymentMethodWebhook(db,f.ownerId,bad)).rejects.toThrow();
    expect(await recordPaymentMethodWebhook(db,f.ownerId,{id:'evt_other',event:'CHECKOUT_PAID',checkout:{id:'checkout_other',externalReference:randomUUID(),customer:'cus_other'}})).toBeNull();
    expect(await recordPaymentMethodWebhook(db,f.ownerId,{id:'evt_other_pay',event:'PAYMENT_CREATED',payment:{id:'pay_other',customer:'cus_other',billingType:'CREDIT_CARD',checkoutSession:'checkout_other',subscription:'sub_other'}})).toBeNull();
    await receiveCheckout('CHECKOUT_CREATED','evt_collision');
    await expect(receiveCheckout('CHECKOUT_PAID','evt_collision')).rejects.toThrow();
    expect((await db.query('SELECT event_name FROM asaas_webhook_events')).rows).toEqual([{event_name:'CHECKOUT_CREATED'}]);
    expect(await checkout()).toEqual(ch);
    expect(await sub()).toEqual(snapshot);
    expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('automacao: sem ID remoto nao recupera por palpite nem restaura PIX',async()=>{
    await openInvoice();post.mockRejectedValueOnce(Error('timeout'));
    expect(await confirmOpen()).toMatchObject({decision:'REVIEW'});
    const ch=await checkout();
    expect(await recordPaymentMethodWebhook(db,f.ownerId,{id:'evt_late_binding',event:'CHECKOUT_CREATED',checkout:{id:checkoutId,externalReference:ch.id,customer:f.customer}})).toMatchObject({payment_method_change:true});
    expect(await recoverAuto()).toMatchObject({decision:'REVIEW'});
    expect(await checkout()).toMatchObject({asaas_checkout_id:null,status:'CREATING'});
    expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('painel: D-10 prova fatura real, previa sem mutacoes, confirma mesma competencia',async()=>{
    const id=await openInvoice(),before=await sub();
    expect(await getPaymentMethodPanel(db,f.ownerId,get)).toMatchObject({invoiceState:'OPEN',canChoose:true,change:null});
    expect(await performPanelAction(db,f.ownerId,{action:'preview',choice:panelChoice()},panelGateway())).toMatchObject({decision:'READY'});
    expect(post).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();
    expect(await confirmOpen()).toMatchObject({decision:'CHECKOUT_READY'});
    expect(remove.mock.calls).toEqual([['/payments/pay_open_pix']]);
    expect(post.mock.calls[0]?.[1]).toMatchObject({subscription:{cycle:'MONTHLY',nextDueDate:f.due},items:[{value:5}]});
    expect(await originalPix()).toMatchObject({id,status:'CANCELED',gateway_status:'DELETED',gateway_response:{pixSwitchPhase:'REMOVED'}});
    expect(await sub()).toEqual(before);expect(await countPayments()).toBe(2);
    await expect(confirmOpen()).rejects.toThrow();expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('fatura aberta: dados incompletos antes de remover PIX',async()=>{
    await openInvoice();customerOverride={phone:null};
    expect(await confirmOpen()).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED'});
    expect(await originalPix()).toMatchObject({status:'PENDING'});expect(remove).not.toHaveBeenCalled();expect(post).not.toHaveBeenCalled();
  });
  it.each([undefined,null,'','  ','sem-arroba','teste@','teste @example.com'])('fatura aberta: email invalido (%s) bloqueia previa e confirmacao antes de mutar',async email=>{
    await openInvoice();
    const before=await sub(),pix=await originalPix();
    const prior=(await db.query('SELECT * FROM payments WHERE id=$1',[f.prior])).rows[0];
    const intents=(await db.query('SELECT * FROM asaas_payment_method_changes ORDER BY id')).rows;
    customerOverride={email};
    expect(await performPanelAction(db,f.ownerId,{action:'preview',choice:panelChoice()},panelGateway())).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:['email']});
    expect(await confirmOpen()).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:['email']});
    expect(await originalPix()).toEqual(pix);expect(await sub()).toEqual(before);
    expect((await db.query('SELECT * FROM payments WHERE id=$1',[f.prior])).rows[0]).toEqual(prior);
    expect((await db.query('SELECT * FROM asaas_payment_method_changes ORDER BY id')).rows).toEqual(intents);
    expect(await countPayments()).toBe(2);
    expect((await db.query('SELECT id FROM asaas_checkout_sessions')).rowCount).toBe(0);
    expect(remove).not.toHaveBeenCalled();expect(post).not.toHaveBeenCalled();
  });
  it('fatura aberta: pagamento no intervalo nao cria cartao',async()=>{
    await openInvoice();
    let n=0;hook=async path=>{if(path==='/payments/pay_open_pix'&&++n===3)extra[0]={...extra[0],status:'RECEIVED',paymentDate:f.today};};
    expect(await confirmOpen()).toMatchObject({decision:'REVIEW'});
    expect(remove).not.toHaveBeenCalled();expect(post).not.toHaveBeenCalled();
    hook=undefined;
    expect(await refreshOpen()).toMatchObject({decision:'PIX_PAID'});
    expect(await originalPix()).toMatchObject({status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
  });
  it('fatura aberta: DELETE incerto sem prova positiva nao repete nem abre cartao',async()=>{
    await openInvoice();remove.mockRejectedValueOnce(Error('timeout'));
    expect(await confirmOpen()).toMatchObject({decision:'REVIEW'});
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});expect(await cancelOpen()).toMatchObject({decision:'REVIEW'});
    expect(remove).toHaveBeenCalledTimes(1);expect(post).not.toHaveBeenCalled();
    expect(await status()).toBe('REVIEW');
    // A late positive removal is recoverable, never followed by another DELETE.
    extra[0]={...extra[0],deleted:true};
    expect(await refreshOpen()).toMatchObject({decision:'PIX_RETURNED'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/payments/pay_open_pix/restore']);
    expect(await originalPix()).toMatchObject({status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
  });
  it('fatura aberta: POST rejeitado explicitamente restaura mesmo PIX',async()=>{
    const id=await openInvoice();const before=await sub();
    post.mockRejectedValueOnce(new CheckoutPostRejected());
    expect(await confirmOpen()).toMatchObject({decision:'PIX_RETURNED'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore']);
    expect(await originalPix()).toMatchObject({id,status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
    expect(await countPayments()).toBe(2);expect(await sub()).toEqual(before);
    expect(await getPaymentMethodPanel(db,f.ownerId,get)).toMatchObject({invoiceState:'OPEN',canChoose:true,change:null});
  });
  it('fatura aberta: apos restaurar, email corrigido permite nova intencao e referencia sem duplicar PIX',async()=>{
    const id=await openInvoice(),before=await sub();
    const prior=(await db.query('SELECT * FROM payments WHERE id=$1',[f.prior])).rows[0];
    post.mockRejectedValueOnce(new CheckoutPostRejected());
    const rejected=await confirmOpen();expect(rejected).toMatchObject({decision:'PIX_RETURNED'});
    const old=await checkout();expect(old).toMatchObject({status:'FAILED',asaas_checkout_id:null});
    const previousIntent=(await originalPix()).gateway_response.pixSwitchIntentId;
    expect(previousIntent).toBeTruthy();
    expect((await db.query('SELECT status FROM asaas_payment_method_changes WHERE id=$1',[previousIntent])).rows[0]).toEqual({status:'CANCELED'});
    const restored=await originalPix();expect(restored).toMatchObject({id,status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
    customerOverride={email:null};
    expect(await performPanelAction(db,f.ownerId,{action:'preview',choice:panelChoice()},panelGateway())).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:['email']});
    expect(await confirmOpen()).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:['email']});
    expect(await originalPix()).toEqual(restored);expect(remove).toHaveBeenCalledTimes(1);expect(post).toHaveBeenCalledTimes(2);
    customerOverride={email:'teste@example.com'};
    expect(await performPanelAction(db,f.ownerId,{action:'preview',choice:panelChoice()},panelGateway())).toMatchObject({decision:'READY'});
    const ready=await confirmOpen();expect(ready).toMatchObject({decision:'CHECKOUT_READY'});
    const nextIntent=(await originalPix()).gateway_response.pixSwitchIntentId;
    expect(nextIntent).toBeTruthy();expect(nextIntent).not.toBe(previousIntent);
    const sessions=(await db.query('SELECT * FROM asaas_checkout_sessions ORDER BY id')).rows;
    expect(sessions).toHaveLength(2);
    expect(sessions.find(q=>q.id===old.id)).toEqual(old);
    const fresh=sessions.find(q=>q.id!==old.id);
    expect(fresh).toMatchObject({status:'PENDING',asaas_checkout_id:checkoutId});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore','/checkouts']);
    expect(post.mock.calls[0]?.[1]).toMatchObject({externalReference:old.id});
    expect(post.mock.calls[2]?.[1]).toMatchObject({externalReference:fresh.id,subscription:{nextDueDate:f.due}});
    expect(remove.mock.calls).toEqual([['/payments/pay_open_pix'],['/payments/pay_open_pix']]);
    expect((await db.query('SELECT status FROM asaas_payment_method_changes WHERE id=$1',[previousIntent])).rows[0]).toEqual({status:'CANCELED'});
    expect((await db.query('SELECT status FROM asaas_payment_method_changes WHERE id=$1',[nextIntent])).rows[0]).toEqual({status:'EXECUTING'});
    expect(await originalPix()).toMatchObject({id,status:'CANCELED',gateway_response:{pixSwitchPhase:'REMOVED',pixSwitchIntentId:nextIntent}});
    expect(await countPayments()).toBe(2);expect(await sub()).toEqual(before);
    expect((await db.query('SELECT * FROM payments WHERE id=$1',[f.prior])).rows[0]).toEqual(prior);
  });
  it('fatura aberta: POST checkout incerto nao restaura nem repete',async()=>{
    await openInvoice();post.mockRejectedValueOnce(Error('timeout'));
    expect(await confirmOpen()).toMatchObject({decision:'REVIEW'});
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});
    expect(await cancelOpen()).toMatchObject({decision:'REVIEW'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts']);
    expect(await originalPix()).toMatchObject({status:'CANCELED',gateway_response:{pixSwitchPhase:'REMOVED'}});
  });
  it('fatura aberta: cancelamento de checkout exige evento terminal exato antes de restaurar',async()=>{
    const id=await openInvoice();const before=await sub();await confirmOpen();
    expect(await cancelOpen()).toMatchObject({decision:'WAIT_PAYMENT'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/checkouts/'+checkoutId+'/cancel']);
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});
    expect(await cancelOpen()).toMatchObject({decision:'REVIEW'});
    expect(await status()).toBe('REVIEW');
    expect(await originalPix()).toMatchObject({id,status:'CANCELED',gateway_response:{pixSwitchPhase:'REMOVED'}});
    expect(await sub()).toEqual(before);
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/checkouts/'+checkoutId+'/cancel']);
    expect(remove.mock.calls).toEqual([['/payments/pay_open_pix']]);
    await terminalCheckout();
    expect(await refreshOpen()).toMatchObject({decision:'PIX_RETURNED'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/checkouts/'+checkoutId+'/cancel','/payments/pay_open_pix/restore']);
    expect(await originalPix()).toMatchObject({id,status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
    expect(await sub()).toEqual(before);expect(await status()).toBe('CANCELED');
  });
  it('fatura aberta: cartao comprovado durante cancelamento prevalece sem restaurar PIX',async()=>{
    const id=await openInvoice(),before=await sub();
    await confirmOpen();
    expect(await cancelOpen()).toMatchObject({decision:'WAIT_PAYMENT'});
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});
    setCard('PENDING');
    expect(await refreshOpen()).toMatchObject({decision:'CARD_SCHEDULED'});
    expect(await sub()).toEqual(before);
    setCard('CONFIRMED');
    expect(await refreshOpen()).toMatchObject({decision:'APPLIED'});
    expect(await sub()).toMatchObject({asaas_subscription_id:remoteId,next_billing_date:f.nextDue});
    expect(await originalPix()).toMatchObject({id,status:'CANCELED',gateway_response:{pixSwitchPhase:'REMOVED'}});
    expect(await countPayments()).toBe(3);
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/checkouts/'+checkoutId+'/cancel']);
    expect(remove.mock.calls).toEqual([['/payments/pay_open_pix']]);
  });
  it('fatura aberta: evento de expiracao sem recorrencia restaura, sem POST cancel',async()=>{
    await openInvoice();await confirmOpen();await terminalCheckout('CHECKOUT_EXPIRED');
    expect(await refreshOpen()).toMatchObject({decision:'PIX_RETURNED'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore']);
  });
  it('fatura aberta: restauracao com timeout jamais repete POST',async()=>{
    await openInvoice();await confirmOpen();await terminalCheckout();
    post.mockRejectedValueOnce(Error('timeout'));
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore']);
    extra[0]={...extra[0],deleted:false};
    expect(await refreshOpen()).toMatchObject({decision:'PIX_RETURNED'});
    expect(post).toHaveBeenCalledTimes(2);
  });
  it('fatura aberta: agendamento preserva periodo e apenas pagamento real aplica cartao',async()=>{
    await openInvoice();const before=await sub();await confirmOpen();
    setCard('PENDING');expect(await refreshOpen()).toMatchObject({decision:'CARD_SCHEDULED'});expect(await sub()).toEqual(before);
    setCard('CONFIRMED');expect(await refreshOpen()).toMatchObject({decision:'APPLIED'});
    expect(await sub()).toMatchObject({asaas_subscription_id:remoteId,next_billing_date:f.nextDue});
    expect(await originalPix()).toMatchObject({status:'CANCELED'});expect(await countPayments()).toBe(3);
    expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('fatura aberta: cancelamento de cartao agendado recupera o PIX original',async()=>{
    const id=await openInvoice(),before=await sub();await confirmOpen();
    setCard('PENDING');expect(await refreshOpen()).toMatchObject({decision:'CARD_SCHEDULED'});
    await db.query("UPDATE asaas_checkout_sessions SET expires_at=NOW()-INTERVAL '2 hours'");
    expect(await cancelOpen()).toMatchObject({decision:'PIX_RETURNED'});
    expect(remove.mock.calls).toEqual([['/payments/pay_open_pix'],['/subscriptions/'+remoteId]]);
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts','/payments/pay_open_pix/restore']);
    expect(await originalPix()).toMatchObject({id,status:'PENDING',gateway_response:{pixSwitchPhase:'RESTORED'}});
    expect(await cardLocal()).toMatchObject({status:'CANCELED',gateway_response:{stage:'CARD_RETURNED_TO_ORIGINAL_PIX'}});
    expect(await sub()).toEqual(before);expect(await countPayments()).toBe(3);
  });
  it('fatura aberta: concorrencia remota impede restauracao de checkout terminal',async()=>{
    await openInvoice();await confirmOpen();await terminalCheckout();
    setCard('PENDING');
    expect(await refreshOpen()).toMatchObject({decision:'REVIEW'});
    expect(post.mock.calls.map(q=>q[0])).toEqual(['/checkouts']);
    expect(await originalPix()).toMatchObject({status:'CANCELED'});
  });
  it('painel: acompanha checkout legado ja iniciado, preservando vigencia',async()=>{
    const before=await sub();
    expect(await start()).toMatchObject({decision:'CHECKOUT_READY'});
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({change:{stage:'CHECKOUT_READY',checkoutUrl}});
    await expect(performPanelAction(db,f.ownerId,{action:'confirm',choice:panelChoice()},panelGateway())).rejects.toThrow();
    setCard('PENDING');
    expect(await performPanelAction(db,f.ownerId,{action:'refresh',intentId:f.intentId},panelGateway())).toMatchObject({decision:'CARD_SCHEDULED'});
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({currentMethod:'PIX',change:{stage:'CARD_SCHEDULED',checkoutUrl:null,canCancel:false}});
    expect(await sub()).toEqual(before);expect(post).toHaveBeenCalledTimes(1);expect(remove).not.toHaveBeenCalled();
  });
  it('painel: confirma apenas pagamento recebido e muda para cartao',async()=>{
    await start();
    setCard('CONFIRMED');
    expect(await performPanelAction(db,f.ownerId,{action:'refresh',intentId:f.intentId},panelGateway())).toMatchObject({decision:'APPLIED'});
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({currentMethod:'CREDIT_CARD',due:f.nextDue,change:null});
    expect(post).toHaveBeenCalledTimes(1);expect(remove).not.toHaveBeenCalled();
  });
  it('painel: cancelamento agendado exige janela segura e retorna PIX',async()=>{
    await scheduled();
    await expect(performPanelAction(db,f.ownerId,{action:'cancel',intentId:f.intentId},panelGateway())).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    await db.query("UPDATE asaas_checkout_sessions SET expires_at=NOW()-INTERVAL '2 hours'");
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({change:{stage:'CARD_SCHEDULED',canCancel:true}});
    expect(await performPanelAction(db,f.ownerId,{action:'cancel',intentId:f.intentId},panelGateway())).toMatchObject({decision:'PIX_RETURNED'});
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({currentMethod:'PIX',change:null,due:f.due});
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it('painel: recusa valor, assinatura, competencia e intencao divergentes',async()=>{
    for(const patch of [{amount:'6.00'},{subscriptionId:randomUUID()},{due:f.nextDue}])
      await expect(performPanelAction(db,f.ownerId,{action:'confirm',choice:{...panelChoice(),...patch}},panelGateway())).rejects.toThrow();
    await expect(performPanelAction(db,f.ownerId,{action:'cancel',intentId:randomUUID()},panelGateway())).rejects.toThrow();
    await expect(performPanelAction(db,randomUUID(),{action:'confirm',choice:panelChoice()},panelGateway())).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();expect(await status()).toBe('REQUESTED');
  });
  it('painel: cancela solicitacao sem operacao remota',async()=>{
    expect(await performPanelAction(db,f.ownerId,{action:'cancel',intentId:f.intentId},panelGateway())).toMatchObject({decision:'CANCELED'});
    expect(await getPaymentMethodPanel(db,f.ownerId)).toMatchObject({currentMethod:'PIX',change:null,canChoose:false,invoiceState:'NOT_OPEN'});
    expect(post).not.toHaveBeenCalled();expect(remove).not.toHaveBeenCalled();
  });
  it('painel: refresh depois de POST incerto nao abre outro checkout',async()=>{
    post.mockRejectedValueOnce(Error('timeout'));
    expect(await start()).toMatchObject({decision:'REVIEW'});
    expect(await performPanelAction(db,f.ownerId,{action:'refresh',intentId:f.intentId},panelGateway())).toMatchObject({decision:'REVIEW'});
    expect(post).toHaveBeenCalledTimes(1);expect(remove).not.toHaveBeenCalled();
  });
  it('cria checkout da mesma conta e competencia sem mudar assinatura',async()=>{
    const before=await sub();
    const result=await start();expect(result).toMatchObject({decision:'CHECKOUT_READY',checkoutUrl,reused:false});
    expect(post).toHaveBeenCalledTimes(1);
    const payload=post.mock.calls[0]?.[1];expect(payload).toMatchObject({customer:f.customer,billingTypes:['CREDIT_CARD'],chargeTypes:['RECURRENT'],subscription:{cycle:'MONTHLY',nextDueDate:f.due},items:[{value:5,quantity:1}]});
    expect(await status()).toBe('EXECUTING');expect(await sub()).toEqual(before);expect(await countPayments()).toBe(1);
    expect(await checkout()).toMatchObject({subscription_id:f.subscription,asaas_customer_id:f.customer,status:'PENDING',asaas_subscription_id:null});
  });
  it('repeticao reutiliza link sem POST novo',async()=>{
    await start();expect(await start()).toMatchObject({decision:'CHECKOUT_READY',reused:true});
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('recusa outra recorrencia antes de reservar',async()=>{
    subs=[{id:'sub_other',customer:f.customer,status:'ACTIVE'}];
    await expect(start()).rejects.toThrow('recorrencia remota');
    expect(await status()).toBe('REQUESTED');expect(post).not.toHaveBeenCalled();
  });
  it('recusa callback invalido antes de reservar',async()=>{
    await expect(startPixToCardCheckout(db,input(),get,post,'http://localhost')).rejects.toThrow('Callback');
    expect(await status()).toBe('REQUESTED');expect(post).not.toHaveBeenCalled();
  });
  it('timeout apos POST mantem REVIEW e nunca repete',async()=>{
    post.mockRejectedValueOnce(new Error('timeout'));
    expect(await start()).toMatchObject({decision:'REVIEW'});expect(await status()).toBe('REVIEW');
    expect(await start()).toMatchObject({decision:'REVIEW'});expect(post).toHaveBeenCalledTimes(1);
  });
  it('link fora de Sandbox nao e entregue e nao gera outro checkout',async()=>{
    post.mockResolvedValueOnce({id:checkoutId,link:'https://www.asaas.com/checkoutSession/show/'+checkoutId});
    expect(await start()).toMatchObject({decision:'REVIEW'});expect(await start()).toMatchObject({decision:'REVIEW'});
    expect(post).toHaveBeenCalledTimes(1);
    expect(await checkout()).toMatchObject({asaas_checkout_id:checkoutId,checkout_url:null});
  });
  it('claim interrompido antes de criar marcador pode prosseguir uma vez',async()=>{
    await reservePaymentMethodExecution(db,{ownerId:f.ownerId,targetMethod:'CREDIT_CARD',expectedDue:f.due},f.intentId,get);
    expect(await start()).toMatchObject({decision:'CHECKOUT_READY'});expect(post).toHaveBeenCalledTimes(1);
  });
  it('registra agendamento sem antecipar vencimento, baixa ou mudar assinatura',async()=>{
    await start();const before=await sub();
    expect(await reconcile()).toMatchObject({decision:'WAIT_PAYMENT'});
    setCard('PENDING');expect(await reconcile()).toMatchObject({decision:'CARD_SCHEDULED',paymentId:payId,nextDue:f.due,reused:false});
    expect(await sub()).toEqual(before);expect(await countPayments()).toBe(2);
    expect(await status()).toBe('EXECUTING');expect(await checkout()).toMatchObject({status:'PENDING',asaas_subscription_id:null});
    expect((await db.query('SELECT status,paid_at,gateway_status,gateway_response,due_date::text FROM payments WHERE gateway_payment_id=$1',[payId])).rows[0]).toMatchObject({
      status:'PENDING',paid_at:null,gateway_status:'PENDING',due_date:f.due,
      gateway_response:{stage:'SCHEDULED',intentId:f.intentId,checkoutSession:checkoutId,subscription:remoteId,paymentDate:null}});
    expect((await db.query('SELECT status FROM restaurants WHERE id=$1',[f.restaurant])).rows[0]?.status).toBe('ACTIVE');
    expect((await db.query('SELECT status FROM payments WHERE id=$1',[f.prior])).rows[0]?.status).toBe('PAID');
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('filtro checkout vazio reconhece agendamento pela prova exata do cliente e GET individual',async()=>{
    await start();setCard('PENDING');checkoutFilterEmpty=true;
    expect(await reconcile()).toMatchObject({decision:'CARD_SCHEDULED',reused:false});
    expect(await reconcile()).toMatchObject({decision:'CARD_SCHEDULED',reused:true});
    expect(await countPayments()).toBe(2);expect((await sub()).next_billing_date).toBe(f.due);
  });
  it('baixa posterior atualiza a mesma linha sem duplicar nem antecipar competencia',async()=>{
    await start();setCard('PENDING');checkoutFilterEmpty=true;
    expect(await reconcile()).toMatchObject({decision:'CARD_SCHEDULED'});
    const original=(await db.query('SELECT id FROM payments WHERE gateway_payment_id=$1',[payId])).rows[0]?.id;
    setCard('RECEIVED');
    expect(await reconcile()).toMatchObject({decision:'APPLIED',nextDue:f.nextDue});
    expect((await db.query('SELECT id,status,paid_at,gateway_response FROM payments WHERE gateway_payment_id=$1',[payId])).rows[0]).toMatchObject({
      id:original,status:'PAID',paid_at:expect.any(Date),gateway_response:{stage:'LINKED'}});
    expect(await countPayments()).toBe(2);expect(await status()).toBe('APPLIED');
    expect(await reconcile()).toMatchObject({decision:'APPLIED',reused:true});
  });
  it('checkout vazio nao permite inferir vinculo apenas por valor e data',async()=>{
    await start();setCard('PENDING',{checkoutSession:'checkout_other'});checkoutFilterEmpty=true;
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});
    expect(await countPayments()).toBe(1);expect((await sub()).asaas_subscription_id).toBeNull();
  });
  it('agendamento recusa recorrencia ou data remota divergente',async()=>{
    await start();setCard('PENDING');subs[0]!.nextDueDate=f.due;
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});
    expect(await countPayments()).toBe(1);
  });
  it('recusa agendamento com outra cobranca da mesma competencia',async()=>{
    await start();setCard('PENDING');checkoutFilterEmpty=true;extra=[{...card,id:'pay_competing'}];
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});
    expect(await countPayments()).toBe(1);
  });
  it('nao promove marcador de agendamento com metadados adulterados',async()=>{
    await start();setCard('PENDING');
    expect(await reconcile()).toMatchObject({decision:'CARD_SCHEDULED'});
    await db.query("UPDATE payments SET gateway_response=jsonb_set(gateway_response,'{intentId}',to_jsonb('other'::text)) WHERE gateway_payment_id=$1",[payId]);
    setCard('RECEIVED');expect(await reconcile()).toMatchObject({decision:'REVIEW'});
    expect((await db.query('SELECT status,paid_at FROM payments WHERE gateway_payment_id=$1',[payId])).rows[0]).toMatchObject({status:'PENDING',paid_at:null});
    expect((await sub()).asaas_subscription_id).toBeNull();expect((await sub()).next_billing_date).toBe(f.due);
  });
  it('pagamento confirmado aplica uma vez, preserva assinatura, PIX e restaurante',async()=>{
    await start();setCard();
    const result=await reconcile();expect(result).toMatchObject({decision:'APPLIED',paymentId:payId,nextDue:f.nextDue});
    expect(await status()).toBe('APPLIED');expect(await sub()).toMatchObject({id:f.subscription,asaas_subscription_id:remoteId,next_billing_date:f.nextDue});
    expect(await countPayments()).toBe(2);expect((await db.query('SELECT status FROM payments WHERE id=$1',[f.prior])).rows[0]?.status).toBe('PAID');
    expect((await db.query('SELECT status FROM restaurants WHERE id=$1',[f.restaurant])).rows[0]?.status).toBe('ACTIVE');
    expect(await reconcile()).toMatchObject({decision:'APPLIED',reused:true});expect(await countPayments()).toBe(2);
  });
  it('valor divergente nao conclui troca',async()=>{
    await start();setCard('CONFIRMED',{value:6});
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});expect((await sub()).asaas_subscription_id).toBeNull();expect(await countPayments()).toBe(1);
  });
  it('competencia ou meio divergente nao conclui troca',async()=>{
    await start();setCard('CONFIRMED',{dueDate:f.nextDue});
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});
    setCard('CONFIRMED',{billingType:'PIX'});expect(await reconcile()).toMatchObject({decision:'REVIEW'});
    expect(await countPayments()).toBe(1);
  });
  it('recusa concorrente remoto e aceita recuperacao por GET apos resolucao',async()=>{
    await start();setCard();extra=[{...card,id:'pay_other',subscription:null,billingType:'PIX'}];
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});expect(await countPayments()).toBe(1);
    extra=[];expect(await reconcile()).toMatchObject({decision:'APPLIED'});expect(await countPayments()).toBe(2);
  });
  it('mudanca local durante GET impede aplicar e mantem guarda',async()=>{
    await start();setCard();
    hook=async path=>{if(path.startsWith('/subscriptions?')){hook=undefined;await db.query("UPDATE subscriptions SET monthly_price=6 WHERE id=$1",[f.subscription]);}};
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});expect((await sub()).asaas_subscription_id).toBeNull();expect(await countPayments()).toBe(1);
  });
  it('duas chamadas concorrentes nunca enviam dois POST',async()=>{
    let enter!:()=>void,release!:()=>void;
    const entered=new Promise<void>(r=>{enter=r;}),barrier=new Promise<void>(r=>{release=r;});
    post.mockImplementationOnce(async()=>{enter();await barrier;return {id:checkoutId,link:checkoutUrl};});
    const first=start();await entered;
    try{await expect(start()).rejects.toThrow('Outra operacao');}
    finally{release();await first;}
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('estorno do PIX anterior impede aplicar nova competencia antecipadamente',async()=>{
    await start();setCard();priorOverride={status:'REFUNDED'};
    expect(await reconcile()).toMatchObject({decision:'REVIEW'});expect(await countPayments()).toBe(1);
  });
  it('cadastro incompleto retorna campos exatos sem reservar ou enviar POST',async()=>{
    customerOverride={phone:null,address:null,addressNumber:null,postalCode:null,province:null,city:null};
    expect(await start()).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:rejectedFields});
    expect(await status()).toBe('REQUESTED');expect(await checkout()).toBeUndefined();expect(post).not.toHaveBeenCalled();
  });
  it('cliente divergente e falha de GET nao reservam nem enviam POST',async()=>{
    customerOverride={id:'cus_other'};await expect(start()).rejects.toThrow('Cliente Asaas divergente');
    customerOverride={};hook=async path=>{if(path.startsWith('/customers/'))throw new Error('GET timeout');};
    await expect(start()).rejects.toThrow('GET timeout');expect(await status()).toBe('REQUESTED');expect(post).not.toHaveBeenCalled();
  });
  it('cadastro muda apos reserva sem despacho e volta para REQUESTED',async()=>{
    let n=0;hook=async path=>{if(path.startsWith('/customers/')&&++n===2)customerOverride={phone:null};};
    expect(await start()).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:['phone']});
    expect(await status()).toBe('REQUESTED');expect(await checkout()).toBeUndefined();expect(post).not.toHaveBeenCalled();
  });
  it('rejeicao explicita marca FAILED e mantem guarda REVIEW',async()=>{
    post.mockRejectedValueOnce(new CheckoutPostRejected());
    expect(await start()).toMatchObject({decision:'REVIEW'});
    expect(await checkout()).toMatchObject({status:'FAILED',asaas_checkout_id:null});expect(await status()).toBe('REVIEW');
    expect(await start()).toMatchObject({decision:'REVIEW'});expect(post).toHaveBeenCalledTimes(1);
  });
  it('recupera 400 comprovado do checkout antigo e faz nova tentativa com UUID novo',async()=>{
    post.mockRejectedValueOnce(new Error('erro antigo mascarado'));
    await start();const old=await checkout();const before=await sub();
    expect(old.status).toBe('CREATING');
    expect(await recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).toMatchObject({decision:'REJECTED_RECOVERED',reused:false});
    expect(await status()).toBe('REQUESTED');
    expect(await sub()).toEqual(before);expect(await countPayments()).toBe(1);
    expect(await start()).toMatchObject({decision:'CHECKOUT_READY'});
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[1]).not.toMatchObject({externalReference:old.id});
    expect((await db.query('SELECT status FROM asaas_checkout_sessions WHERE id=$1',[old.id])).rows[0]?.status).toBe('FAILED');
    expect(await recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).toMatchObject({decision:'REJECTED_RECOVERED',reused:true});
    expect(await start()).toMatchObject({decision:'CHECKOUT_READY',reused:true});expect(post).toHaveBeenCalledTimes(2);
  });
  it('mantem REVIEW se cadastro da rejeicao ainda incompleto',async()=>{
    post.mockRejectedValueOnce(new Error('erro antigo'));await start();const old=await checkout();customerOverride={city:null};
    expect(await recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).toMatchObject({decision:'CUSTOMER_DATA_REQUIRED',missingFields:['city']});
    expect(await status()).toBe('REVIEW');expect((await checkout()).status).toBe('CREATING');expect(post).toHaveBeenCalledTimes(1);
  });
  it('rejeita evidencia errada ou evento de checkout presente sem resetar',async()=>{
    post.mockRejectedValueOnce(new Error('erro antigo'));await start();const old=await checkout();
    await expect(recoverRejectedPixToCardCheckout(db,input(),{...recoveryProof(old.id),customerId:'cus_other'},get)).rejects.toThrow('Cliente da rejeicao');
    await db.query("INSERT INTO asaas_webhook_events(event_name,payload) VALUES('CHECKOUT_CREATED',$1::jsonb)",[JSON.stringify({checkout:{externalReference:old.id,id:checkoutId}})]);
    await expect(recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).rejects.toThrow('evento');
    expect(await status()).toBe('REVIEW');expect((await checkout()).status).toBe('CREATING');
  });
  it('recusa recuperar se listagem mostrar cobranca ou PIX anterior estornado',async()=>{
    post.mockRejectedValueOnce(new Error('erro antigo'));await start();const old=await checkout();
    extra=[{id:'pay_other',customer:f.customer,dueDate:f.due,billingType:'PIX',value:5,status:'PENDING'}];
    await expect(recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).rejects.toThrow('concorrente');
    extra=[];priorOverride={status:'REFUNDED'};
    await expect(recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).rejects.toThrow('concorrente');
    expect(await status()).toBe('REVIEW');expect((await checkout()).status).toBe('CREATING');expect(post).toHaveBeenCalledTimes(1);
  });
  it('recusa recuperar se ID remoto ja existe embora link tenha falhado',async()=>{
    post.mockResolvedValueOnce({id:checkoutId,link:'https://www.asaas.com/checkoutSession/show/'+checkoutId});
    await start();const old=await checkout();
    await expect(recoverRejectedPixToCardCheckout(db,input(),recoveryProof(old.id),get)).rejects.toThrow('Sessao rejeitada');
    expect(await status()).toBe('REVIEW');expect(post).toHaveBeenCalledTimes(1);
  });
  it('preflight de cancelamento so consulta e nao altera agendamento',async()=>{
    await scheduled();const before=await sub(),payment=await cardLocal();
    expect(await undo('preview')).toMatchObject({decision:'CANCEL_READY',paymentId:payId,remoteSubscriptionId:remoteId});
    expect(remove).not.toHaveBeenCalled();expect(await sub()).toEqual(before);expect(await cardLocal()).toEqual(payment);expect(await status()).toBe('EXECUTING');
  });
  it('remove apenas recorrencia futura e preserva PIX pago, acesso, competencia e guarda',async()=>{
    await scheduled();const before=await sub();
    expect(await undo()).toMatchObject({decision:'CARD_CANCEL_CONFIRMED',reused:false});
    expect(remove).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledWith('/subscriptions/'+remoteId);
    expect(await cardLocal()).toMatchObject({status:'CANCELED',paid_at:null,gateway_status:'DELETED',gateway_response:{stage:'CARD_CANCEL_CONFIRMED',cardCancelRequestedAt:expect.any(String),cardCancelConfirmedAt:expect.any(String)}});
    expect(await sub()).toEqual(before);expect(await countPayments()).toBe(2);expect(await status()).toBe('REVIEW');
    expect(await checkout()).toMatchObject({asaas_checkout_id:checkoutId,asaas_subscription_id:null,checkout_url:null});
    expect((await db.query('SELECT status FROM payments WHERE id=$1',[f.prior])).rows[0]?.status).toBe('PAID');
    expect((await db.query('SELECT status FROM restaurants WHERE id=$1',[f.restaurant])).rows[0]?.status).toBe('ACTIVE');
    await expect(db.query(`INSERT INTO payments(owner_user_id,restaurant_id,subscription_id,amount,due_date,status,gateway_provider,gateway_response)
      VALUES($1,$2,$3,5,$4,'PENDING','ASAAS','{"origin":"SERVIU_PIX_MONTHLY_V1","stage":"RESERVED"}')`,
      [f.ownerId,f.restaurant,f.subscription,f.due])).rejects.toThrow('Competencia reservada');
    expect(await undo('reconcile')).toMatchObject({decision:'CARD_CANCEL_CONFIRMED',reused:true});expect(remove).toHaveBeenCalledTimes(1);
  });
  it('timeout apos DELETE recupera por GET e nao envia outro DELETE',async()=>{
    await scheduled();remove.mockImplementationOnce(async()=>{
      if(card)card={...card,deleted:true};deletedSubs=subs.map(q=>({...q,status:'INACTIVE',deleted:true}));subs=[];
      throw Error('timeout');
    });
    expect(await undo()).toMatchObject({decision:'CARD_CANCEL_CONFIRMED'});
    expect(await undo()).toMatchObject({decision:'CARD_CANCEL_CONFIRMED',reused:true});expect(remove).toHaveBeenCalledTimes(1);
  });
  it('timeout sem prova mantem marcador e REVIEW sem repetir DELETE',async()=>{
    await scheduled();remove.mockRejectedValueOnce(Error('timeout'));
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(await status()).toBe('REVIEW');
    expect(await cardLocal()).toMatchObject({status:'PENDING',gateway_response:{stage:'CARD_CANCEL_REQUESTED'}});
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(remove).toHaveBeenCalledTimes(1);
  });
  it('recusa se primeira mensalidade do cartao ja foi paga',async()=>{
    await scheduled();setCard('RECEIVED');
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(remove).not.toHaveBeenCalled();expect(await status()).toBe('EXECUTING');
  });
  it('recusa cobranca adicional na recorrencia mesmo se nao listada pelo cliente futuro',async()=>{
    await scheduled();otherLinked=[{...card,id:'pay_hidden'}];
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(remove).not.toHaveBeenCalled();
  });
  it('recusa PIX anterior estornado ou assinatura diferente no gateway',async()=>{
    await scheduled();priorOverride={status:'REFUNDED'};
    expect(await undo()).toMatchObject({decision:'REVIEW'});priorOverride={};subs[0]!.customer='cus_other';
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(remove).not.toHaveBeenCalled();
  });
  it('recusa mudanca local durante verificacao antes do DELETE',async()=>{
    await scheduled();hook=async path=>{if(path.includes('/payments?limit=100')){hook=undefined;await db.query('UPDATE payments SET amount=6 WHERE gateway_payment_id=$1',[payId]);}};
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(remove).not.toHaveBeenCalled();
  });
  it('nao encerra pela ausencia da recorrencia na lista sem prova positiva de remocao',async()=>{
    await scheduled();deletedProofMissing=true;
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(await cardLocal()).toMatchObject({status:'PENDING',gateway_response:{stage:'CARD_CANCEL_REQUESTED'}});
    deletedProofMissing=false;
    expect(await undo('reconcile')).toMatchObject({decision:'CARD_CANCEL_CONFIRMED'});expect(remove).toHaveBeenCalledTimes(1);
  });
  it('nao baixa localmente se cobranca continuar ativa apos remocao da recorrencia',async()=>{
    await scheduled();remove.mockImplementationOnce(async()=>{deletedSubs=subs.map(q=>({...q,status:'INACTIVE',deleted:true}));subs=[];return {id:remoteId,deleted:true};});
    expect(await undo()).toMatchObject({decision:'REVIEW'});expect(await cardLocal()).toMatchObject({status:'PENDING',gateway_response:{stage:'CARD_CANCEL_REQUESTED'}});
    expect(await undo('reconcile')).toMatchObject({decision:'REVIEW'});expect(remove).toHaveBeenCalledTimes(1);
  });
  it('recusa cancelamento em Production sem DELETE',async()=>{
    await scheduled();process.env.ASAAS_ENV='production';await expect(undo()).rejects.toThrow('restrita');expect(remove).not.toHaveBeenCalled();
  });
  it('reconcile nao autoriza DELETE sem marcador de solicitacao',async()=>{
    await scheduled();expect(await undo('reconcile')).toMatchObject({decision:'REVIEW'});
    expect(remove).not.toHaveBeenCalled();expect(await status()).toBe('EXECUTING');
  });
  async function removedForReturn(){
    await scheduled();expect(await undo()).toMatchObject({decision:'CARD_CANCEL_CONFIRMED'});
    await db.query("UPDATE asaas_checkout_sessions SET expires_at=NOW()-INTERVAL '2 hours'");
  }
  const finalize=()=>finalizeScheduledCardReturn(db,input(),get);
  it('finaliza retorno PIX liberando guarda e preservando vencimento, sem POST/DELETE novo',async()=>{
    await removedForReturn();const before=await sub();
    expect(await finalize()).toMatchObject({decision:'PIX_RETURNED',nextDue:f.due});
    expect(await status()).toBe('CANCELED');expect(await sub()).toEqual(before);
    expect(await checkout()).toMatchObject({status:'CANCELED',checkout_url:null,asaas_checkout_id:checkoutId});
    expect(await cardLocal()).toMatchObject({status:'CANCELED',paid_at:null,gateway_response:{stage:'CARD_RETURNED_TO_PIX',cardReturnFinalizedAt:expect.any(String)}});
    expect(await countPayments()).toBe(2);expect(post).toHaveBeenCalledTimes(1);expect(remove).toHaveBeenCalledTimes(1);
    const a=(await db.query('SELECT checkout_session_id,execution_reserved_at,resolved_at FROM asaas_payment_method_changes WHERE id=$1',[f.intentId])).rows[0];
    expect(a).toMatchObject({checkout_session_id:null,execution_reserved_at:null,resolved_at:expect.any(Date)});
    expect(await finalize()).toMatchObject({decision:'ALREADY_FINALIZED'});expect(await countPayments()).toBe(2);expect(remove).toHaveBeenCalledTimes(1);
  });
  it('mantem guarda antes de expirar checkout mais margem',async()=>{
    await scheduled();await undo();expect(await finalize()).toMatchObject({decision:'REVIEW'});expect(await status()).toBe('REVIEW');
  });
  it('recusa recorrencia individual nao excluida mesmo com lista deletedOnly',async()=>{
    await removedForReturn();hook=async path=>{if(path==='/subscriptions/'+remoteId)throw Error('timeout');};
    expect(await finalize()).toMatchObject({decision:'REVIEW'});expect(await status()).toBe('REVIEW');
  });
  it('recusa outra cobranca futura depois do cancelamento',async()=>{
    await removedForReturn();extra=[{...card,id:'pay_other',deleted:false}];
    expect(await finalize()).toMatchObject({decision:'REVIEW'});expect(await status()).toBe('REVIEW');
  });
  it('rollback real se ultima gravacao de encerramento falhar',async()=>{
    await removedForReturn();
    await db.query("ALTER TABLE asaas_payment_method_changes ADD CONSTRAINT test_close_fail CHECK(status<>'CANCELED')");
    try{expect(await finalize()).toMatchObject({decision:'REVIEW'});expect(await status()).toBe('REVIEW');expect(await checkout()).toMatchObject({status:'PENDING'});expect(await cardLocal()).toMatchObject({gateway_response:{stage:'CARD_CANCEL_CONFIRMED'}});}
    finally{await db.query('ALTER TABLE asaas_payment_method_changes DROP CONSTRAINT test_close_fail');}
  });
  it('recusa producao antes de consultar gateway',async()=>{
    process.env.ASAAS_ENV='production';await expect(start()).rejects.toThrow('restrita');expect(post).not.toHaveBeenCalled();expect(await status()).toBe('REQUESTED');
  });
});
