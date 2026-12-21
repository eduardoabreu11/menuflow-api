import type {GatewayGet} from './asaasPaymentMethodChangeEvidence.js';
export type PaidCardProof={customer:string;remoteSubscriptionId:string;checkoutId:string;priorPaymentId:string;priorDue:string;futurePaymentId:string;due:string;amount:string;priorAmount:string;nextRemoteDue:string};
type Charge={id:string;customer:string;subscription:string;checkoutSession:string;billingType:string;status:string;deleted?:boolean;dueDate:string;originalDueDate?:string|null;value:number;paymentDate?:string|null;clientPaymentDate?:string|null;confirmedDate?:string|null};
type Sub={id:string;customer:string;status:string;deleted?:boolean;billingType:string;cycle:string;value:number;nextDueDate:string};
export function cardCents(v:unknown){if((typeof v!=='string'&&typeof v!=='number')||!/^\d+(\.\d{1,2})?$/.test(String(v)))return null;const n=Math.round(Number(v)*100);return Number.isSafeInteger(n)&&n>0?n:null;}
export function requireCardProof(ok:unknown,reason:string):asserts ok{if(!ok)throw new Error(reason);}
const money=(v:unknown,e:unknown)=>cardCents(v)!==null&&cardCents(v)===cardCents(e);
const date=(d:unknown)=>typeof d==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d+'T00:00:00Z'));
export function matchesPriorCard(x:Charge|undefined,p:PaidCardProof){
 return !!x&&x.id===p.priorPaymentId&&x.customer===p.customer&&x.subscription===p.remoteSubscriptionId&&x.checkoutSession===p.checkoutId&&x.billingType==='CREDIT_CARD'&&x.deleted!==true&&['CONFIRMED','RECEIVED'].includes(x.status)&&x.dueDate===p.priorDue&&(!x.originalDueDate||x.originalDueDate===p.priorDue)&&money(x.value,p.priorAmount)&&[x.paymentDate,x.clientPaymentDate,x.confirmedDate].some(date);
}
async function list<T>(get:GatewayGet,path:string){const r=await get<{data:T[];hasMore:boolean}>(path);requireCardProof(r&&Array.isArray(r.data)&&r.hasMore===false&&r.data.length<=100&&r.data.every(x=>x&&typeof x==='object'),'Listagem incompleta');return r.data;}
export async function verifyPaidCardToPix(p:PaidCardProof,get:GatewayGet,removed:boolean){
 requireCardProof(/^cus_[A-Za-z0-9_]+$/.test(p.customer)&&/^sub_[A-Za-z0-9_]+$/.test(p.remoteSubscriptionId)&&/^[A-Za-z0-9_-]{8,150}$/.test(p.checkoutId)&&[p.priorPaymentId,p.futurePaymentId].every(x=>/^pay_[A-Za-z0-9_]+$/.test(x))&&p.priorPaymentId!==p.futurePaymentId&&[p.priorDue,p.due,p.nextRemoteDue].every(date)&&cardCents(p.amount)!==null&&cardCents(p.priorAmount)!==null,'Identidade financeira invalida');
 const future=(x:Charge|undefined)=>!!x&&x.id===p.futurePaymentId&&x.customer===p.customer&&x.subscription===p.remoteSubscriptionId&&x.checkoutSession===p.checkoutId&&x.billingType==='CREDIT_CARD'&&money(x.value,p.amount)&&x.dueDate===p.due&&(!x.originalDueDate||x.originalDueDate===p.due)&&!x.paymentDate&&!x.clientPaymentDate&&!x.confirmedDate&&(removed?(x.deleted===true&&['PENDING','DELETED'].includes(x.status)):(x.deleted!==true&&x.status==='PENDING'));
 const recurrence=(x:Sub|undefined)=>!!x&&x.id===p.remoteSubscriptionId&&x.customer===p.customer&&x.billingType==='CREDIT_CARD'&&x.cycle==='MONTHLY'&&money(x.value,p.amount)&&x.nextDueDate===p.nextRemoteDue&&(removed?(x.deleted===true&&x.status==='INACTIVE'):(x.deleted!==true&&x.status==='ACTIVE'));
 const params=(extra:Record<string,string>={})=>new URLSearchParams({customer:p.customer,limit:'100',offset:'0',...extra}).toString();
 const sid=encodeURIComponent(p.remoteSubscriptionId);
 requireCardProof(matchesPriorCard(await get<Charge>('/payments/'+encodeURIComponent(p.priorPaymentId)),p),'Cartao anterior nao comprovado');
 requireCardProof(future(await get<Charge>('/payments/'+encodeURIComponent(p.futurePaymentId))),'Cartao futuro pago, nao removido ou divergente');
 requireCardProof(recurrence(await get<Sub>('/subscriptions/'+sid)),'Recorrencia individual divergente');
 const subs=await list<Sub>(get,'/subscriptions?'+params());
 requireCardProof(removed?subs.length<=1&&subs.every(recurrence):subs.length===1&&recurrence(subs[0]),'Recorrencia concorrente');
 if(removed){const deleted=await list<Sub>(get,'/subscriptions?'+params({deletedOnly:'true'}));const exact=deleted.filter(x=>x.id===p.remoteSubscriptionId);requireCardProof(exact.length===1&&recurrence(exact[0]),'Prova positiva de exclusao ausente');}
 const upcoming=await list<Charge>(get,'/payments?'+params({'dueDate[ge]':p.due.slice(0,7)+'-01'}));
 requireCardProof(removed?upcoming.length<=1&&upcoming.every(future):upcoming.length===1&&future(upcoming[0]),'Cobranca futura concorrente');
 const linked=await list<Charge>(get,'/subscriptions/'+sid+'/payments?limit=100&offset=0');
 // The selected pilot has exactly two known charges. Older additional history is
 // intentionally not inferred; other accounts require a wider audited policy.
 const exactPrior=linked.filter(x=>matchesPriorCard(x,p)),exactFuture=linked.filter(future);
 requireCardProof(linked.length===exactPrior.length+exactFuture.length&&exactPrior.length<=1&&exactFuture.length<=1&&
   (removed||(exactPrior.length===1&&exactFuture.length===1)),'Cobrancas da recorrencia divergentes');
}
