import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const db=vi.hoisted(()=>({query:vi.fn(),release:vi.fn()}));
vi.mock('../database/database.js',()=>({pool:{connect:async()=>db}}));
import {syncAsaasRecurringPayment} from '../services/asaas/asaasRecurringPaymentService.js';
const payment={id:'pay_deleted',subscription:'sub_test',customer:'cus_test',status:'PENDING',
  deleted:true,value:10,dueDate:'2026-12-06',originalDueDate:'2026-12-06',checkoutSession:'checkout_test'};
const subscription={id:'sub_test',customer:'cus_test',cycle:'MONTHLY',value:10,status:'ACTIVE'};
const localId='84726d10-6471-4df4-a2b2-4404d46ae486';
const remote=vi.fn();
function response(x:unknown){return {ok:true,json:async()=>x};}
function writes(){return db.query.mock.calls.filter(([sql])=>typeof sql==='string'&&sql.includes('UPDATE payments'));}
describe('recurring deletion proof',()=>{
 beforeEach(()=>{
  vi.resetAllMocks();vi.stubEnv('ASAAS_ENV','sandbox');vi.stubEnv('ASAAS_BASE_URL','https://api-sandbox.asaas.com/v3');vi.stubEnv('ASAAS_API_KEY','mock');
  vi.stubGlobal('fetch',remote);
  remote.mockResolvedValueOnce(response(payment)).mockResolvedValueOnce(response(subscription));
  db.query.mockImplementation(async(sql:string)=>{
   if(sql.includes('FOR UPDATE OF s, c'))return {rows:[{id:'local-sub',owner_user_id:'local-owner',restaurant_id:'restaurant',monthly_price:10,asaas_checkout_id:'checkout_test'}]};
   if(sql.includes('UPDATE payments'))return {rows:[{id:localId}]};
   return {rows:[]};
  });
 });
 afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
 it('normaliza PENDING deleted true, apenas registro exato e nao pago',async()=>{
  expect(await syncAsaasRecurringPayment(payment.id,undefined,{onlyDeletedLocalId:localId})).toMatchObject({processed:true,status:'CANCELED',paymentId:localId});
  expect(writes()).toHaveLength(1);
  const [sql,args]=writes()[0]!;
  expect(sql).toContain("paid_at IS NULL AND status IN ('PENDING','OVERDUE')");
  expect(sql).toContain('owner_user_id=$2');
  expect(args[6]).toBe(localId);
  expect(JSON.parse(args[5])).toMatchObject({deleted:true,status:'PENDING'});
  expect(remote.mock.calls.every(([,opts])=>opts.method==='GET')).toBe(true);
 });
 it('nao aplica se remoto restaurado ou possivelmente pago',async()=>{
  for(const patch of [{deleted:false},{paymentDate:'2026-12-07'},{status:'RECEIVED'}]){
   remote.mockReset().mockResolvedValueOnce(response({...payment,...patch})).mockResolvedValueOnce(response(subscription));
   expect(await syncAsaasRecurringPayment(payment.id,undefined,{onlyDeletedLocalId:localId})).toMatchObject({processed:false});
  }
  expect(writes()).toHaveLength(0);
 });
 it('se registro local nao elegivel, rollback sem inserir ou alterar outro',async()=>{
  db.query.mockImplementation(async(sql:string)=>{
   if(sql.includes('FOR UPDATE OF s, c'))return {rows:[{id:'local-sub',owner_user_id:'local-owner',restaurant_id:'restaurant',monthly_price:10,asaas_checkout_id:'checkout_test'}]};
   return {rows:[]};
  });
  expect(await syncAsaasRecurringPayment(payment.id)).toMatchObject({processed:false});
  expect(db.query.mock.calls.some(([s])=>s==='ROLLBACK')).toBe(true);
  expect(db.query.mock.calls.some(([s])=>String(s).includes('INSERT INTO payments'))).toBe(false);
 });
});
