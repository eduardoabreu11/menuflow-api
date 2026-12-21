import type {GatewayGet} from './asaasPaymentMethodChangeEvidence.js';

export type ReturnedCardProof={customer:string;paymentId:string;subscriptionId:string;checkoutId:string;due:string;amount:string};
type Payment={id:string;customer:string;subscription:string;checkoutSession:string;billingType:string;dueDate:string;originalDueDate?:string;value:number;status:string;deleted?:boolean;paymentDate?:string|null;clientPaymentDate?:string|null;confirmedDate?:string|null};
type Subscription={id:string;customer:string;billingType:string;cycle:string;value:number;status:string;deleted?:boolean};
function cents(v:unknown){const s=String(v);if(!/^\d+(\.\d{1,2})?$/.test(s))return null;const n=Math.round(Number(s)*100);return n>0&&Number.isSafeInteger(n)?n:null;}
function requireProof(ok:unknown){if(!ok)throw Error('Remocao do cartao ou ausencia de concorrencia nao comprovada');}
async function list<T>(get:GatewayGet,path:string):Promise<T[]>{
 const r=await get<{data:T[];hasMore:boolean}>(path);
 requireProof(r&&Array.isArray(r.data)&&r.hasMore===false&&r.data.length<=100&&r.data.every(x=>x&&typeof x==='object'));
 return r.data;
}
export async function verifyReturnedCardRemote(p:ReturnedCardProof,get:GatewayGet){
 requireProof(/^cus_[A-Za-z0-9_]+$/.test(p.customer)&&/^pay_[A-Za-z0-9_]+$/.test(p.paymentId)&&/^sub_[A-Za-z0-9_]+$/.test(p.subscriptionId)&&/^[A-Za-z0-9_-]{8,150}$/.test(p.checkoutId)&&/^\d{4}-\d{2}-\d{2}$/.test(p.due)&&cents(p.amount)!==null);
 const card=(x:Payment|undefined)=>!!x&&x.id===p.paymentId&&x.customer===p.customer&&x.subscription===p.subscriptionId&&x.checkoutSession===p.checkoutId&&x.billingType==='CREDIT_CARD'&&x.deleted===true&&['PENDING','DELETED'].includes(x.status)&&x.dueDate===p.due&&(!x.originalDueDate||x.originalDueDate===p.due)&&cents(x.value)===cents(p.amount)&&!x.paymentDate&&!x.clientPaymentDate&&!x.confirmedDate;
 const sub=(x:Subscription|undefined)=>!!x&&x.id===p.subscriptionId&&x.customer===p.customer&&x.deleted===true&&x.status==='INACTIVE'&&x.billingType==='CREDIT_CARD'&&x.cycle==='MONTHLY'&&cents(x.value)===cents(p.amount);
 const safe=(rows:Payment[])=>rows.length<=1&&rows.every(card);
 const query=(extra:Record<string,string>={})=>new URLSearchParams({customer:p.customer,limit:'100',offset:'0',...extra}).toString();
 const pay=encodeURIComponent(p.paymentId),sid=encodeURIComponent(p.subscriptionId);
 requireProof(card(await get<Payment>('/payments/'+pay)));
 requireProof(sub(await get<Subscription>('/subscriptions/'+sid)));
 const deleted=await list<Subscription>(get,'/subscriptions?'+query({deletedOnly:'true'}));
 const exact=deleted.filter(x=>x.id===p.subscriptionId);
 requireProof(exact.length===1&&sub(exact[0]));
 const active=await list<Subscription>(get,'/subscriptions?'+query());
 requireProof(active.length<=1&&active.every(sub));
 requireProof(safe(await list<Payment>(get,'/payments?'+query({'dueDate[ge]':p.due.slice(0,7)+'-01'}))));
 requireProof(safe(await list<Payment>(get,'/subscriptions/'+sid+'/payments?limit=100&offset=0')));
 requireProof(safe(await list<Payment>(get,'/payments?'+new URLSearchParams({checkoutSession:p.checkoutId,limit:'100',offset:'0'}).toString())));
}
