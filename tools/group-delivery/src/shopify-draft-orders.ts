import {ShopifyAdminAuth,ShopifyAuthError} from './shopify-auth.js';
// The Shopify GraphQL Admin boundary for Group Delivery payment invoices (Draft Orders). Step 1 of the Draft Orders
// integration: this file is the API client only. Nothing imports it yet (no route, config, migration or flag).
//
// Business flow it serves (later steps): after the owner approves a group, one draft order per participating customer is
// created; the customer pays its invoiceUrl through Shopify Checkout with the store's payment provider; the backend then
// reads the draft (status COMPLETED + its order PAID) and records the payment. Webhooks, if added, are only a trigger to
// read again: payment is never taken from a webhook body.
//
// Operations (Admin GraphQL, version SHOPIFY_ADMIN_API_VERSION, default 2026-10). Field names are the ones the DO-1
// development-store run used (34/34 PASS, 2026-12-09), except lineItems.variant{id}, which DO-1 did not read.
//  - draftOrderCreate(input)               one draft per reference; NOT idempotent at Shopify, so callers must claim a
//                                          reference first and, after an ambiguous answer, find it by tag before any retry
//  - draftOrder(id)                        state, totals, invoice URL and the completed order (payment verification)
//  - draftOrders(query:"tag:gd-draft-REF") find a draft whose creation answer was lost
//  - draftOrderDelete(input:{id})          ends an unpaid invoice (the payment deadline); a refusal is reported, never assumed
//  - orders(query:"tag:gd-draft-REF")      a draft's tags are copied to its order (DO-1): finds a payment made around a deletion
//  - currentAppInstallation.accessScopes   write_draft_orders is checked before any mutation (fails closed, nothing sent)
//
// Data rules: no customer data is ever sent (no email, phone, name, address or customer id; the store is on Basic
// without Level 2 protected customer data). The invoice URL is a bearer link to pay: it is returned to the caller but
// never put into an error, a log line or an audit detail. Errors are fixed strings and contain no response bodies.

export interface DraftOrdersSettings {domain:string;clientId:string;clientSecret:string;version:string}
// Same meaning as shopify-orders.ts OrderErrorKind, plus:
// SCOPE_MISSING: the app lacks write_draft_orders (or, to create, read_products) (nothing sent; fail closed, not retried automatically).
// MULTIPLE_MATCHES: more than one draft or order carries one reference tag (needs the owner; never picked automatically).
export type DraftOrderErrorKind='TIMEOUT'|'NETWORK'|'HTTP'|'INVALID_RESPONSE'|'NOT_EXECUTED'|'AUTH'|'NOT_SENT'|'SCOPE_MISSING'|'MULTIPLE_MATCHES';
export class ShopifyDraftOrderError extends Error {
 constructor(public kind:DraftOrderErrorKind,public operation:string){super('Shopify '+operation+' '+kind);this.name='ShopifyDraftOrderError';}
 /** Shopify may or may not have acted: the caller must find the result again (by tag or id) before doing anything else. */
 get ambiguous(){return ['TIMEOUT','NETWORK','HTTP','INVALID_RESPONSE'].includes(this.kind);}
}

// Each entry is satisfied by any one of its scopes. read_products: every draft read asks for lineItems.variant{id}, which
// Shopify withholds without it; a draft created without it could not be read back or found again (left CREATING).
export const DRAFT_REQUIRED_SCOPES:readonly (readonly string[])[]=[['write_draft_orders'],['read_products','write_products']];
// Deleting needs only write_draft_orders: a lost read_products must never stop a cancelled or expired draft from being deleted.
export const DRAFT_DELETE_SCOPES:readonly (readonly string[])[]=[['write_draft_orders']];
export const DRAFT_TAG_PREFIX='gd-draft-';
// Our own reference per draft (a later migration stores it uniquely). Lowercase letters and digits, so the tag
// (prefix + reference) stays within 40 characters and needs no quoting in a search query.
const REFERENCE=/^[a-z0-9]{12,31}$/;
export const draftReferenceTag=(reference:string)=>{
 if(!REFERENCE.test(reference))throw Error('Invalid draft reference');
 return DRAFT_TAG_PREFIX+reference;
};
export const DRAFT_TAGS=(groupPublicId:string,reference:string)=>['group-delivery','group:'+groupPublicId,draftReferenceTag(reference)];

export interface DraftInvoiceLine {variantId:string;quantity:number}
export interface DraftInvoiceInput {
 reference:string;groupPublicId:string;areaName:string;
 // Variants and quantities only: Shopify prices them (the caller compares the result with the approved total).
 lines:DraftInvoiceLine[];
 // One fixed custom group-delivery shipping line (DO-1: kept unchanged through checkout).
 shipping:{title:string;agorot:bigint};
 // Holds stock only. It is NOT the payment deadline: DO-1 showed the invoice stays payable after it passes. The payment
 // deadline is enforced by the caller deleting the draft.
 reserveInventoryUntil:Date;
}
export type DraftStatus='OPEN'|'INVOICE_SENT'|'COMPLETED';
// One OrderTransaction as Shopify reports it (Admin GraphQL OrderTransaction: kind, status, gateway, manualPaymentGateway,
// test, amountSet). Values are kept as reported; deciding what counts as a verified checkout payment is the service's job.
export type OrderPayment={id:string;kind:string;status:string;gateway:string|null;manual:boolean;test:boolean;agorot:bigint;currency:string};
// transactions: null when Shopify returned no readable list (never treated as paid); truncated: more than TX_READ exist.
export type PaymentEvidence={transactions:OrderPayment[]|null;transactionsTruncated:boolean};
export type DraftOrderLink={id:string;name:string;financialStatus:string;cancelledAt:string|null;totalAgorot:bigint;outstandingAgorot:bigint;test:boolean}&PaymentEvidence;
export type DraftSnapshot={
 id:string;name:string;status:DraftStatus;ready:boolean;
 invoiceUrl:string|null;
 reserveInventoryUntil:string|null;completedAt:string|null;taxesIncluded:boolean;tags:string[];
 currency:string;totalAgorot:bigint;subtotalAgorot:bigint;taxAgorot:bigint;shippingAgorot:bigint;
 shippingLine:{title:string;custom:boolean;agorot:bigint}|null;
 lines:{variantId:string|null;quantity:number;unitAgorot:bigint}[];linesTruncated:boolean;
 order:DraftOrderLink|null;
};
export type TaggedOrder={id:string;name:string;financialStatus:string;cancelledAt:string|null;totalAgorot:bigint;test:boolean;sourceName:string|null}&PaymentEvidence;
export type DraftCreateOutcome={state:'CREATED';draft:DraftSnapshot}|{state:'REJECTED';code:string;fields:string[]};
// DELETED: Shopify answered with this draft's deletedId. REFUSED: Shopify answered with userErrors and did not delete;
// the draft may still be payable. The code is a best-effort label from the message text; callers act on a fresh read.
export type DraftDeleteOutcome={state:'DELETED'}|{state:'REFUSED';code:'CHECKOUT_IN_PROGRESS'|'COMPLETED'|'NOT_FOUND'|'REJECTED'};
export interface DraftOrderGateway {
 checkAccess():Promise<void>;
 createDraft(input:DraftInvoiceInput,notAfter?:number):Promise<DraftCreateOutcome>;
 draft(id:string):Promise<DraftSnapshot|null>;
 findDraftByReference(reference:string):Promise<DraftSnapshot|null>;
 deleteDraft(id:string,notAfter?:number):Promise<DraftDeleteOutcome>;
 ordersByReference(reference:string):Promise<TaggedOrder[]>;
}

const DRAFT_ID=/^gid:\/\/shopify\/DraftOrder\/[1-9]\d{0,19}$/;
const ORDER_ID=/^gid:\/\/shopify\/Order\/[1-9]\d{0,19}$/;
const VARIANT_ID=/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STATUSES=new Set<DraftStatus>(['OPEN','INVOICE_SENT','COMPLETED']);
const LINES_READ=50,MAX_LINES=50,MAX_QUANTITY=999;
const money=(agorot:bigint)=>(agorot/100n).toString()+'.'+(agorot%100n).toString().padStart(2,'0');
const agorotOf=(amount:unknown)=>{
 if(typeof amount!=='string'||!/^\d{1,9}(\.\d{1,2})?$/.test(amount))return null;
 const [whole,fraction='']=amount.split('.');return BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
};
const PRE_EXECUTION_ERRORS=new Set(['THROTTLED','MAX_COST_EXCEEDED','ACCESS_DENIED']);
const amount=(f:string)=>f+'{shopMoney{amount}}';
// read_orders (included in write_orders). One more than the service ever accepts, so a longer list is seen as truncated.
export const TX_READ=20;
const TX_FIELDS=`transactions(first:${TX_READ+1}){id kind status gateway manualPaymentGateway test amountSet{shopMoney{amount currencyCode}}}`;
const ORDER_TX_ID=/^gid:\/\/shopify\/OrderTransaction\/[1-9]\d{0,19}$/;
// A list that cannot be read exactly is reported as missing (null): the payment then needs the owner, never recorded.
export function paymentEvidence(list:unknown):PaymentEvidence{
 if(!Array.isArray(list))return {transactions:null,transactionsTruncated:false};
 const out:OrderPayment[]=[];
 for(const t of list.slice(0,TX_READ)){
  const agorot=agorotOf(t?.amountSet?.shopMoney?.amount),currency=t?.amountSet?.shopMoney?.currencyCode;
  if(typeof t?.id!=='string'||!ORDER_TX_ID.test(t.id)||typeof t.kind!=='string'||typeof t.status!=='string'||(t.gateway!==null&&typeof t.gateway!=='string')
   ||typeof t.manualPaymentGateway!=='boolean'||typeof t.test!=='boolean'||agorot===null||typeof currency!=='string')return {transactions:null,transactionsTruncated:false};
  out.push({id:t.id,kind:t.kind,status:t.status,gateway:t.gateway?String(t.gateway).slice(0,100):null,manual:t.manualPaymentGateway,test:t.test,agorot,currency});
 }
 return {transactions:out,transactionsTruncated:list.length>TX_READ};
}
const DRAFT_FIELDS=`id name status ready invoiceUrl completedAt reserveInventoryUntil taxesIncluded tags
 totalPriceSet{shopMoney{amount currencyCode}} ${amount('subtotalPriceSet')} ${amount('totalTaxSet')} ${amount('totalShippingPriceSet')}
 shippingLine{title custom ${amount('originalPriceSet')}}
 lineItems(first:${LINES_READ}){nodes{quantity variant{id} ${amount('originalUnitPriceSet')}}}
 order{id name test displayFinancialStatus cancelledAt totalPriceSet{shopMoney{amount currencyCode}} ${amount('totalOutstandingSet')} ${TX_FIELDS}}`;
const SCOPES='query GroupDeliveryDraftScopes{currentAppInstallation{accessScopes{handle}}}';
const CREATE=`mutation GroupDeliveryDraftCreate($input:DraftOrderInput!){draftOrderCreate(input:$input){draftOrder{${DRAFT_FIELDS}} userErrors{field message}}}`;
const READ=`query GroupDeliveryDraft($id:ID!){draftOrder(id:$id){${DRAFT_FIELDS}}}`;
const FIND=`query GroupDeliveryDraftByReference($query:String!){draftOrders(first:2,query:$query){nodes{${DRAFT_FIELDS}}}}`;
const DELETE='mutation GroupDeliveryDraftDelete($input:DraftOrderDeleteInput!){draftOrderDelete(input:$input){deletedId userErrors{field message}}}';
const ORDERS=`query GroupDeliveryDraftOrders($query:String!){orders(first:5,query:$query){nodes{id name test sourceName displayFinancialStatus cancelledAt tags totalPriceSet{shopMoney{amount currencyCode}} ${TX_FIELDS}}}}`;
const ORDERS_READ=5;

// An https link without embedded credentials (its path carries the secret, so it is never echoed or logged).
const invoiceUrlOf=(value:unknown)=>{
 if(value===null)return null;
 if(typeof value!=='string'||value.length>2048)return undefined;
 try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password&&u.hostname.includes('.')?value:undefined;}catch{return undefined;}
};
const deleteCode=(messages:string[]):'CHECKOUT_IN_PROGRESS'|'COMPLETED'|'NOT_FOUND'|'REJECTED'=>{
 const text=messages.join(' ').toLowerCase();
 if(text.includes('checkout')&&text.includes('progress'))return 'CHECKOUT_IN_PROGRESS';
 if(text.includes('completed'))return 'COMPLETED';
 if(text.includes('not exist')||text.includes('not found'))return 'NOT_FOUND';
 return 'REJECTED';
};

export class ShopifyDraftOrders implements DraftOrderGateway {
 private auth:ShopifyAdminAuth;
 private access:Promise<Set<string>>|null=null;
 constructor(private settings:DraftOrdersSettings,private http:typeof fetch=fetch,private timeoutMs=15000,auth?:ShopifyAdminAuth,private now:()=>number=()=>Date.now()){
  this.auth=auth??new ShopifyAdminAuth({domain:settings.domain,clientId:settings.clientId,clientSecret:settings.clientSecret},http,timeoutMs);
 }
 private async token(operation:string){
  try{return await this.auth.accessToken();}
  catch(error){if(error instanceof ShopifyAuthError)throw new ShopifyDraftOrderError('AUTH',operation);throw error;}
 }
 // Same transport rules as shopify-orders.ts: one fresh token after a 401 (a 401 request is never executed), 429 and
 // pre-execution top-level errors are NOT_EXECUTED. strict (the two mutations): a top-level error counts as "not
 // executed" only when no data came back and every error code is one Shopify raises before executing; otherwise ambiguous.
 private async graphql(operation:string,query:string,variables:Record<string,unknown>,strict=false,notAfter?:number,retried=false):Promise<any>{
  const token=await this.token(operation);
  if(notAfter!==undefined&&this.now()>notAfter)throw new ShopifyDraftOrderError('NOT_SENT',operation);
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.timeoutMs);
  let response:Response;
  try{
   response=await this.http('https://'+this.settings.domain+'/admin/api/'+this.settings.version+'/graphql.json',{method:'POST',redirect:'error',signal:controller.signal,
    headers:{'Content-Type':'application/json',Accept:'application/json','X-Shopify-Access-Token':token},body:JSON.stringify({query,variables})});
  }catch{clearTimeout(timer);throw new ShopifyDraftOrderError(controller.signal.aborted?'TIMEOUT':'NETWORK',operation);}
  if(response.status===401){
   clearTimeout(timer);this.auth.invalidate(token);
   if(retried)throw new ShopifyDraftOrderError('AUTH',operation);
   return this.graphql(operation,query,variables,strict,notAfter,true);
  }
  try{
   if(response.status===429)throw new ShopifyDraftOrderError('NOT_EXECUTED',operation);
   if(!response.ok)throw new ShopifyDraftOrderError('HTTP',operation);
   let body:any;try{body=await response.json();}catch{throw new ShopifyDraftOrderError(controller.signal.aborted?'TIMEOUT':'INVALID_RESPONSE',operation);}
   if(Array.isArray(body?.errors)&&body.errors.length){
    const before=!body?.data||Object.values(body.data).every(v=>v===null);
    const codes=body.errors.map((e:any)=>String(e?.extensions?.code));
    if(strict&&!(before&&codes.every((c:string)=>PRE_EXECUTION_ERRORS.has(c))))throw new ShopifyDraftOrderError('INVALID_RESPONSE',operation);
    if(codes.includes('ACCESS_DENIED'))this.access=null;
    throw new ShopifyDraftOrderError('NOT_EXECUTED',operation);
   }
   if(!body?.data||typeof body.data!=='object')throw new ShopifyDraftOrderError('INVALID_RESPONSE',operation);
   return body.data;
  }finally{clearTimeout(timer);}
 }
 /** Fails closed (SCOPE_MISSING) unless the installation holds every entry of required (default: what creating needs).
  *  The scope list is cached only once it satisfies DRAFT_REQUIRED_SCOPES, so a newly approved scope is seen at once. */
 async checkAccess(required:readonly (readonly string[])[]=DRAFT_REQUIRED_SCOPES){
  if(!this.access)this.access=(async()=>{
   const data=await this.graphql('accessScopes',SCOPES,{});
   const list=data.currentAppInstallation?.accessScopes;
   if(!Array.isArray(list)||!list.every((s:any)=>typeof s?.handle==='string'))throw new ShopifyDraftOrderError('INVALID_RESPONSE','accessScopes');
   return new Set<string>(list.map((s:any)=>s.handle));
  })().catch(error=>{this.access=null;throw error;});
  const pending=this.access,held=await pending;
  const holds=(list:readonly (readonly string[])[])=>list.every(any=>any.some(scope=>held.has(scope)));
  if(!holds(DRAFT_REQUIRED_SCOPES)&&this.access===pending)this.access=null;
  if(!holds(required))throw new ShopifyDraftOrderError('SCOPE_MISSING','accessScopes');
 }
 private snapshot(node:any,operation:string):DraftSnapshot{
  const bad=()=>new ShopifyDraftOrderError('INVALID_RESPONSE',operation);
  if(typeof node?.id!=='string'||!DRAFT_ID.test(node.id)||typeof node.name!=='string'||!node.name||node.name.length>40)throw bad();
  if(!STATUSES.has(node.status)||typeof node.ready!=='boolean'||typeof node.taxesIncluded!=='boolean')throw bad();
  const invoiceUrl=invoiceUrlOf(node.invoiceUrl??null);if(invoiceUrl===undefined)throw bad();
  const optionalTime=(v:unknown)=>{if(v===null||v===undefined)return null;if(typeof v!=='string'||Number.isNaN(Date.parse(v)))throw bad();return v;};
  if(!Array.isArray(node.tags)||!node.tags.every((t:unknown)=>typeof t==='string'))throw bad();
  const total=agorotOf(node.totalPriceSet?.shopMoney?.amount),currency=node.totalPriceSet?.shopMoney?.currencyCode;
  const subtotal=agorotOf(node.subtotalPriceSet?.shopMoney?.amount),tax=agorotOf(node.totalTaxSet?.shopMoney?.amount),shipping=agorotOf(node.totalShippingPriceSet?.shopMoney?.amount);
  if(total===null||subtotal===null||tax===null||shipping===null||typeof currency!=='string')throw bad();
  let shippingLine:DraftSnapshot['shippingLine']=null;
  if(node.shippingLine!==null&&node.shippingLine!==undefined){
   const price=agorotOf(node.shippingLine.originalPriceSet?.shopMoney?.amount);
   if(typeof node.shippingLine.title!=='string'||typeof node.shippingLine.custom!=='boolean'||price===null)throw bad();
   shippingLine={title:node.shippingLine.title,custom:node.shippingLine.custom,agorot:price};
  }
  const nodes=node.lineItems?.nodes;if(!Array.isArray(nodes))throw bad();
  const lines=nodes.map((l:any)=>{
   const unit=agorotOf(l?.originalUnitPriceSet?.shopMoney?.amount),variantId=l?.variant===null?null:l?.variant?.id;
   if(unit===null||!Number.isSafeInteger(l?.quantity)||l.quantity<1||(variantId!==null&&(typeof variantId!=='string'||!VARIANT_ID.test(variantId))))throw bad();
   return {variantId,quantity:l.quantity,unitAgorot:unit};
  });
  let order:DraftOrderLink|null=null;
  if(node.order!==null&&node.order!==undefined){
   const o=node.order,ot=agorotOf(o.totalPriceSet?.shopMoney?.amount),out=agorotOf(o.totalOutstandingSet?.shopMoney?.amount);
   if(typeof o.id!=='string'||!ORDER_ID.test(o.id)||typeof o.name!=='string'||typeof o.displayFinancialStatus!=='string'||typeof o.test!=='boolean'||ot===null||out===null)throw bad();
   order={id:o.id,name:o.name,financialStatus:o.displayFinancialStatus,cancelledAt:optionalTime(o.cancelledAt),totalAgorot:ot,outstandingAgorot:out,test:o.test,...paymentEvidence(o.transactions)};
  }
  // A COMPLETED draft always has its order; anything else is a response we do not understand.
  if((node.status==='COMPLETED')!==(order!==null))throw bad();
  return {id:node.id,name:node.name,status:node.status,ready:node.ready,invoiceUrl,reserveInventoryUntil:optionalTime(node.reserveInventoryUntil),
   completedAt:optionalTime(node.completedAt),taxesIncluded:node.taxesIncluded,tags:node.tags,currency,totalAgorot:total,subtotalAgorot:subtotal,
   taxAgorot:tax,shippingAgorot:shipping,shippingLine,lines,linesTruncated:nodes.length>=LINES_READ,order};
 }
 private validate(input:DraftInvoiceInput){
  draftReferenceTag(input.reference);
  if(!UUID.test(input.groupPublicId))throw Error('Invalid group id');
  if(typeof input.areaName!=='string'||!input.areaName.trim()||input.areaName.length>80)throw Error('Invalid area name');
  if(!Array.isArray(input.lines)||!input.lines.length||input.lines.length>MAX_LINES)throw Error('Invalid lines');
  const seen=new Set<string>();
  for(const line of input.lines){
   if(!VARIANT_ID.test(line?.variantId)||seen.has(line.variantId))throw Error('Invalid line variant');
   if(!Number.isSafeInteger(line.quantity)||line.quantity<1||line.quantity>MAX_QUANTITY)throw Error('Invalid line quantity');
   seen.add(line.variantId);
  }
  const title=input.shipping?.title;
  if(typeof title!=='string'||!title.trim()||title.length>60)throw Error('Invalid shipping title');
  if(typeof input.shipping.agorot!=='bigint'||input.shipping.agorot<0n||input.shipping.agorot>100000n)throw Error('Invalid shipping amount');
  const until=input.reserveInventoryUntil;
  if(!(until instanceof Date)||Number.isNaN(until.getTime())||until.getTime()<=this.now())throw Error('Invalid reservation time');
 }
 async createDraft(input:DraftInvoiceInput,notAfter?:number):Promise<DraftCreateOutcome>{
  this.validate(input);
  await this.checkAccess();
  const data=await this.graphql('draftOrderCreate',CREATE,{input:{
   // Business data only: no email, phone, customer, address or purchasing entity (and none in note or tags).
   lineItems:input.lines.map(line=>({variantId:line.variantId,quantity:line.quantity})),
   shippingLine:{title:input.shipping.title,priceWithCurrency:{amount:money(input.shipping.agorot),currencyCode:'ILS'}},
   tags:DRAFT_TAGS(input.groupPublicId,input.reference),
   note:'משלוח קבוצתי · '+input.areaName+' · קבוצה '+input.groupPublicId,
   reserveInventoryUntil:new Date(Math.floor(input.reserveInventoryUntil.getTime()/1000)*1000).toISOString().replace('.000Z','Z')
  }},true,notAfter);
  const payload=data.draftOrderCreate;
  if(!payload||!Array.isArray(payload.userErrors))throw new ShopifyDraftOrderError('INVALID_RESPONSE','draftOrderCreate');
  if(payload.userErrors.length){
   // Definitive: Shopify did not create a draft. Only field paths are kept (messages may echo input values).
   const fields=payload.userErrors.map((e:any)=>Array.isArray(e?.field)?e.field.map(String).join('.').replace(/[^A-Za-z0-9_.]/g,'').slice(0,60):'').filter(Boolean).slice(0,5);
   return {state:'REJECTED',code:'DRAFT_REJECTED',fields};
  }
  const draft=this.snapshot(payload.draftOrder,'draftOrderCreate');
  // The new draft must carry our reference: otherwise it cannot be found again after a lost answer.
  if(!draft.tags.includes(draftReferenceTag(input.reference)))throw new ShopifyDraftOrderError('INVALID_RESPONSE','draftOrderCreate');
  return {state:'CREATED',draft};
 }
 /** The draft, or null when Shopify has no such draft (deleted). */
 async draft(id:string){
  if(!DRAFT_ID.test(id))throw Error('Invalid draft order id');
  const data=await this.graphql('draftOrder',READ,{id});
  if(data.draftOrder===null)return null;
  const draft=this.snapshot(data.draftOrder,'draftOrder');
  if(draft.id!==id)throw new ShopifyDraftOrderError('INVALID_RESPONSE','draftOrder');
  return draft;
 }
 async findDraftByReference(reference:string){
  const tag=draftReferenceTag(reference);
  const data=await this.graphql('draftOrders',FIND,{query:'tag:'+tag});
  const nodes=data.draftOrders?.nodes;
  if(!Array.isArray(nodes))throw new ShopifyDraftOrderError('INVALID_RESPONSE','draftOrders');
  // Shopify's search may also match similar tags: only an exact tag counts.
  const matches=nodes.filter((n:any)=>Array.isArray(n?.tags)&&n.tags.includes(tag));
  if(matches.length>1)throw new ShopifyDraftOrderError('MULTIPLE_MATCHES','draftOrders');
  return matches.length?this.snapshot(matches[0],'draftOrders'):null;
 }
 async deleteDraft(id:string,notAfter?:number):Promise<DraftDeleteOutcome>{
  if(!DRAFT_ID.test(id))throw Error('Invalid draft order id');
  await this.checkAccess(DRAFT_DELETE_SCOPES);
  const data=await this.graphql('draftOrderDelete',DELETE,{input:{id}},true,notAfter);
  const payload=data.draftOrderDelete;
  if(!payload||!Array.isArray(payload.userErrors))throw new ShopifyDraftOrderError('INVALID_RESPONSE','draftOrderDelete');
  if(payload.userErrors.length)return {state:'REFUSED',code:deleteCode(payload.userErrors.map((e:any)=>String(e?.message??'')))};
  if(payload.deletedId!==id)throw new ShopifyDraftOrderError('INVALID_RESPONSE','draftOrderDelete');
  return {state:'DELETED'};
 }
 /** Orders carrying this reference's tag (copied from the draft at completion): a payment made around a deletion. */
 async ordersByReference(reference:string){
  const tag=draftReferenceTag(reference);
  const data=await this.graphql('orders',ORDERS,{query:'tag:'+tag});
  const nodes=data.orders?.nodes;
  if(!Array.isArray(nodes))throw new ShopifyDraftOrderError('INVALID_RESPONSE','orders');
  if(nodes.length>=ORDERS_READ)throw new ShopifyDraftOrderError('MULTIPLE_MATCHES','orders');
  return nodes.filter((n:any)=>Array.isArray(n?.tags)&&n.tags.includes(tag)).map((n:any):TaggedOrder=>{
   const total=agorotOf(n.totalPriceSet?.shopMoney?.amount);
   if(typeof n.id!=='string'||!ORDER_ID.test(n.id)||typeof n.name!=='string'||typeof n.displayFinancialStatus!=='string'||typeof n.test!=='boolean'||total===null
    ||(n.cancelledAt!==null&&typeof n.cancelledAt!=='string')||(n.sourceName!==null&&n.sourceName!==undefined&&typeof n.sourceName!=='string'))
    throw new ShopifyDraftOrderError('INVALID_RESPONSE','orders');
   return {id:n.id,name:n.name,financialStatus:n.displayFinancialStatus,cancelledAt:n.cancelledAt,totalAgorot:total,test:n.test,sourceName:n.sourceName??null,...paymentEvidence(n.transactions)};
  });
 }
}
