import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterAll,beforeAll,beforeEach,describe,expect,it } from 'vitest';
import { requestPaymentMethodChange,reservePaymentMethodExecution,cancelRequestedPaymentMethodChange,reviewPaymentMethodExecution } from '../services/asaas/asaasPaymentMethodChangeIntent.js';
import type { GatewayGet } from '../services/asaas/asaasPaymentMethodChangeEvidence.js';
import type { PaymentMode } from '../services/asaas/asaasPaymentMethodChangePreview.js';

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
type Seed={ownerId:string;subscription:string;prior:string;due:string;previousDue:string;customer:string;mode:PaymentMode};
let f:Seed;
async function seed(mode:PaymentMode='PIX'):Promise<Seed>{
  const ownerId=randomUUID(),subscription=randomUUID(),prior=randomUUID(),customer='cus_test_'+ownerId.replace(/-/g,'');
  const date=(await db.query<{due:string;previous_due:string}>(`SELECT
    (date_trunc('month',NOW() AT TIME ZONE 'America/Fortaleza')+INTERVAL '1 month')::date::text AS due,
    date_trunc('month',NOW() AT TIME ZONE 'America/Fortaleza')::date::text AS previous_due`)).rows[0]!;
  await db.query("INSERT INTO users VALUES($1,'RESTAURANT_OWNER',$2)",[ownerId,customer]);
  await db.query("INSERT INTO subscriptions(id,owner_user_id,status,billing_pause_state,next_billing_date,monthly_price,asaas_subscription_id) VALUES($1,$2,'ACTIVE','RUNNING',$3,5,$4)",[subscription,ownerId,date.due,mode==='PIX'?null:'sub_test']);
  if(mode==='PIX'){
    await db.query(`INSERT INTO payments(id,owner_user_id,subscription_id,amount,due_date,status,paid_at,gateway_provider,gateway_payment_id,gateway_status,gateway_response)
      VALUES($1,$2,$3,5,$4,'PAID',NOW(),'ASAAS','pay_prior','RECEIVED',$5::jsonb)`,[prior,ownerId,subscription,date.previous_due,
      JSON.stringify({origin:'SERVIU_PIX_MONTHLY_V1',stage:'LINKED',pixRenewalAppliedAt:'test'})]);
  }else{
    const checkout=randomUUID();
    await db.query("INSERT INTO asaas_checkout_sessions(id,owner_user_id,subscription_id,amount,status,asaas_checkout_id,asaas_subscription_id,asaas_customer_id) VALUES($1,$2,$3,5,'PAID','checkout_test','sub_test',$4)",[checkout,ownerId,subscription,customer]);
    await db.query("INSERT INTO asaas_webhook_events VALUES('CHECKOUT_PAID',$1::jsonb,NOW())",[JSON.stringify({checkout:{id:'checkout_test',externalReference:checkout}})]);
  }
  process.env.ASAAS_PAYMENT_METHOD_CHANGE_OWNER_ID=ownerId;
  return {ownerId,subscription,prior,due:date.due,previousDue:date.previous_due,customer,mode};
}
const input=()=>({ownerId:f.ownerId,targetMethod:f.mode==='PIX'?'CREDIT_CARD' as const:'PIX' as const,expectedDue:f.due});
function getMock(extra?:()=>Promise<void>):GatewayGet{
  return async <T>(path:string):Promise<T>=>{
    if(path==='/payments/pay_prior')return {id:'pay_prior',customer:f.customer,dueDate:f.previousDue,value:5,status:'RECEIVED',billingType:'PIX',externalReference:f.prior} as unknown as T;
    if(path==='/subscriptions/sub_test')return {id:'sub_test',customer:f.customer,cycle:'MONTHLY',value:5,billingType:'CREDIT_CARD',status:'ACTIVE',nextDueDate:f.due} as unknown as T;
    if(path.startsWith('/payments?')){if(extra)await extra();return {data:[],hasMore:false} as unknown as T;}
    throw new Error('Unexpected GET');
  };
}
async function pixReservation(due=f.due){
  return db.query(`INSERT INTO payments(owner_user_id,subscription_id,amount,due_date,status,gateway_provider,gateway_response)
    VALUES($1,$2,5,$3,'PENDING','ASAAS','{"origin":"SERVIU_PIX_MONTHLY_V1","stage":"RESERVED"}')`,[f.ownerId,f.subscription,due]);
}
async function checkoutInsert(id:string=randomUUID(),sub:string|null=null){
  return db.query("INSERT INTO asaas_checkout_sessions(id,owner_user_id,subscription_id,amount,status,asaas_customer_id) VALUES($1,$2,$3,5,'CREATING',$4)",[id,f.ownerId,sub,f.customer]);
}
const intentCount=async()=>Number((await db.query<{n:string}>('SELECT count(*) AS n FROM asaas_payment_method_changes')).rows[0]!.n);
describe.skipIf(!enabled)('Troca de pagamento - reserva duravel, PostgreSQL isolado + GET mockado',()=>{
  beforeAll(async()=>{
    admin=new Pool(opts());await check(admin);await admin.query('CREATE SCHEMA '+schema);created=true;
    db=new Pool({...opts(),max:8,options:'-c search_path='+schema+' -c timezone=America/Fortaleza'});
    await check(db,schema);
    await db.query(`CREATE TABLE users(id uuid PRIMARY KEY,role text,asaas_customer_id text);
      CREATE TABLE subscriptions(id uuid PRIMARY KEY,owner_user_id uuid REFERENCES users(id),status text,billing_pause_state text,next_billing_date date,monthly_price numeric(10,2),asaas_subscription_id text);
      CREATE TABLE payments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_user_id uuid REFERENCES users(id),subscription_id uuid REFERENCES subscriptions(id),amount numeric(10,2),due_date date,status text,paid_at timestamptz,gateway_provider text,gateway_payment_id text,gateway_status text,gateway_response jsonb);
      CREATE TABLE asaas_checkout_sessions(id uuid PRIMARY KEY,owner_user_id uuid REFERENCES users(id),subscription_id uuid REFERENCES subscriptions(id),amount numeric(10,2),status text,asaas_checkout_id text,asaas_subscription_id text,asaas_customer_id text);
      CREATE TABLE asaas_webhook_events(event_name text,payload jsonb,processed_at timestamptz);`);
    const sql=readFileSync(new URL('../database/migrations/024_asaas_payment_method_changes.sql',import.meta.url),'utf8');
    await db.query(sql);
    console.log('[PAYMENT CHANGE PG] local isolated schema='+schema);
  },20000);
  beforeEach(async()=>{
    await db.query('TRUNCATE asaas_payment_method_changes,asaas_webhook_events,asaas_checkout_sessions,payments,subscriptions,users');
    Object.assign(process.env,{ASAAS_ENV:'sandbox',ASAAS_BASE_URL:'https://api-sandbox.asaas.com/v3',ASAAS_PAYMENT_METHOD_CHANGE_ENABLED:'true',DB_HOST:'localhost'});
    f=await seed();
  });
  afterAll(async()=>{
    for(const [k,v] of previous){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    try{if(db)await db.end();}
    finally{try{if(created&&admin){await check(admin);await admin.query('DROP SCHEMA '+schema+' CASCADE');console.log('[PAYMENT CHANGE PG] isolated schema removed='+schema);}}finally{if(admin)await admin.end();}}
  },20000);
  it('registra PIX para cartao sem tocar assinatura, pagamento anterior ou gerar checkout',async()=>{
    const before=(await db.query('SELECT * FROM subscriptions')).rows;
    const prior=(await db.query('SELECT * FROM payments')).rows;
    const r=await requestPaymentMethodChange(db,input(),getMock());
    expect(r).toMatchObject({status:'REQUESTED',from:'PIX',to:'CREDIT_CARD',targetDue:f.due,checkoutSessionId:null});
    expect((await db.query('SELECT * FROM subscriptions')).rows).toEqual(before);
    expect((await db.query('SELECT * FROM payments')).rows).toEqual(prior);
    expect((await db.query('SELECT * FROM asaas_checkout_sessions')).rowCount).toBe(0);
  });
  it('registra cartao para PIX sem desvincular a recorrencia',async()=>{
    f=await seed('CREDIT_CARD');
    const r=await requestPaymentMethodChange(db,input(),getMock());
    expect(r).toMatchObject({status:'REQUESTED',from:'CREDIT_CARD',to:'PIX'});
    expect((await db.query('SELECT asaas_subscription_id FROM subscriptions WHERE id=$1',[f.subscription])).rows[0]?.asaas_subscription_id).toBe('sub_test');
  });
  it('repeticao reutiliza mesma intencao',async()=>{
    const a=await requestPaymentMethodChange(db,input(),getMock()),b=await requestPaymentMethodChange(db,input(),getMock());
    expect(b).toMatchObject({id:a.id,reused:true});expect(await intentCount()).toBe(1);
  });
  it('pedido ainda nao executado nao impede faturamento normal',async()=>{
    await requestPaymentMethodChange(db,input(),getMock());
    await pixReservation();
    expect((await db.query('SELECT id FROM payments')).rowCount).toBe(2);
  });
  it('cancela apenas intencao pendente, permite novo pedido e preserva historico',async()=>{
    const a=await requestPaymentMethodChange(db,input(),getMock());
    expect(await cancelRequestedPaymentMethodChange(db,f.ownerId,a.id)).toMatchObject({status:'CANCELED'});
    expect(await cancelRequestedPaymentMethodChange(db,f.ownerId,a.id)).toMatchObject({status:'CANCELED',reused:true});
    const b=await requestPaymentMethodChange(db,input(),getMock());
    expect(b.id).not.toBe(a.id);expect(await intentCount()).toBe(2);
  });
  it('recusa novo pedido com cobranca da competencia',async()=>{
    await pixReservation();
    await expect(requestPaymentMethodChange(db,input(),getMock())).rejects.toThrow('Troca nao elegivel');
    expect(await intentCount()).toBe(0);
  });
  it('revalida cobranca inserida enquanto gateway era consultado',async()=>{
    await expect(requestPaymentMethodChange(db,input(),getMock(async()=>{await pixReservation();}))).rejects.toThrow('Estado financeiro mudou');
    expect(await intentCount()).toBe(0);
  });
  it('claim atomico impede PIX e checkout concorrentes e autoriza somente UUID reservado',async()=>{
    const a=await requestPaymentMethodChange(db,input(),getMock());
    const b=await reservePaymentMethodExecution(db,input(),a.id,getMock());
    expect(b).toMatchObject({status:'EXECUTING'});expect(b.checkoutSessionId).toMatch(/^[a-f0-9-]{36}$/);
    await expect(pixReservation()).rejects.toThrow('Competencia reservada');
    await expect(checkoutInsert()).rejects.toThrow('Checkout concorrente');
    await checkoutInsert(b.checkoutSessionId!,f.subscription);
    expect((await db.query('SELECT * FROM asaas_checkout_sessions')).rowCount).toBe(1);
    await expect(cancelRequestedPaymentMethodChange(db,f.ownerId,a.id)).rejects.toThrow('Execucao iniciada');
  });
  it('claim concorrente nao dispara segundo executor',async()=>{
    const a=await requestPaymentMethodChange(db,input(),getMock());
    let release!:()=>void,enter!:()=>void;
    const barrier=new Promise<void>(r=>{release=r;}),entered=new Promise<void>(r=>{enter=r;});
    const first=reservePaymentMethodExecution(db,input(),a.id,getMock(async()=>{enter();await barrier;}));
    await entered;
    try{await expect(reservePaymentMethodExecution(db,input(),a.id,getMock())).rejects.toThrow('Outra operacao');}
    finally{release();await first;}
    await expect(reservePaymentMethodExecution(db,input(),a.id,getMock())).rejects.toThrow('Troca nao reservavel');
  });
  it('resultado remoto incerto mantem guarda em REVIEW',async()=>{
    const a=await requestPaymentMethodChange(db,input(),getMock());
    await reservePaymentMethodExecution(db,input(),a.id,getMock());
    expect(await reviewPaymentMethodExecution(db,f.ownerId,a.id)).toMatchObject({status:'REVIEW'});
    await expect(pixReservation()).rejects.toThrow('Competencia reservada');
    await expect(cancelRequestedPaymentMethodChange(db,f.ownerId,a.id)).rejects.toThrow('Execucao iniciada');
  });
  it('preserva recebimento de eventos financeiros de cartao durante claim inverso',async()=>{
    f=await seed('CREDIT_CARD');
    const a=await requestPaymentMethodChange(db,input(),getMock());
    const b=await reservePaymentMethodExecution(db,input(),a.id,getMock());
    expect(b.checkoutSessionId).toBeNull();
    await db.query("INSERT INTO payments(owner_user_id,subscription_id,amount,due_date,status,gateway_provider,gateway_response) VALUES($1,$2,5,$3,'PAID','ASAAS','{}')",[f.ownerId,f.subscription,f.due]);
    expect((await db.query('SELECT id FROM payments WHERE subscription_id=$1',[f.subscription])).rowCount).toBe(1);
    await expect(pixReservation()).rejects.toThrow('Competencia reservada');
  });
  it('recusa owner fora do piloto, Production e estado sem flag antes de GET',async()=>{
    const fail:GatewayGet=async()=>{throw new Error('GET indevido');};
    await expect(requestPaymentMethodChange(db,{...input(),ownerId:randomUUID()},fail)).rejects.toThrow('restrita');
    process.env.ASAAS_ENV='production';
    await expect(requestPaymentMethodChange(db,input(),fail)).rejects.toThrow('restrita');
    process.env.ASAAS_ENV='sandbox';process.env.ASAAS_PAYMENT_METHOD_CHANGE_ENABLED='false';
    await expect(requestPaymentMethodChange(db,input(),fail)).rejects.toThrow('restrita');
    expect(await intentCount()).toBe(0);
  });
});
