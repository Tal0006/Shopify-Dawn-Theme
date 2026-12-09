// In-memory Shopify Draft Orders gateway shared by the invoice tests (never a network request).
import {ShopifyDraftOrderError,draftReferenceTag,type DraftOrderGateway,type DraftInvoiceInput,type DraftSnapshot,type TaggedOrder,type OrderPayment} from '../src/shopify-draft-orders.js';
// The gateway name the fake's checkout reports; test configurations accept it via DRAFT_INVOICE_PAYMENT_GATEWAYS.

export const V=(n:number)=>'gid://shopify/ProductVariant/'+n;
export const HOUR=3600000;
export type Order={id:string;name:string;financialStatus:string;cancelledAt:string|null;totalAgorot:bigint;outstandingAgorot:bigint;test:boolean;transactions:OrderPayment[]|null;transactionsTruncated:boolean};
type Stored={snap:DraftSnapshot;deleted:boolean};
// Shopify ids are unique store-wide, so one sequence serves every fake (they share one database).
let seq=1000;
export const TEST_GATEWAY='test-checkout';
export const tx=(over:Partial<OrderPayment>={}):OrderPayment=>({id:'gid://shopify/OrderTransaction/'+(++seq),kind:'SALE',status:'SUCCESS',gateway:TEST_GATEWAY,manual:false,test:false,agorot:0n,currency:'ILS',...over});
// In-memory Shopify: prices Shopify charges now, behaviour queues per operation and every call made.
export class FakeShopify implements DraftOrderGateway {
 prices=new Map<string,bigint>();
 taxesIncluded=true;
 shippingOverride:null|{custom?:boolean;agorot?:bigint;title?:string}=null;
 dropLine=false;
 drafts=new Map<string,Stored>();
 orders:(TaggedOrder&{tags:string[]})[]=[];
 calls:{op:string;input?:any}[]=[];
 create:string[]=[];remove:string[]=[];read:string[]=[];
 count=(op:string)=>this.calls.filter(c=>c.op===op).length;
 live=()=>[...this.drafts.values()].filter(d=>!d.deleted);
 async checkAccess(){}
 private build(input:DraftInvoiceInput):DraftSnapshot{
  const id='gid://shopify/DraftOrder/'+(++seq);
  const lines=input.lines.filter((_,i)=>!(this.dropLine&&i===0)).map(l=>({variantId:l.variantId,quantity:l.quantity,unitAgorot:this.prices.get(l.variantId)??12500n}));
  const subtotal=lines.reduce((s,l)=>s+l.unitAgorot*BigInt(l.quantity),0n);
  const ship={title:input.shipping.title,custom:true,agorot:input.shipping.agorot,...this.shippingOverride};
  const tax=this.taxesIncluded?0n:subtotal*18n/100n;
  return {id,name:'#D'+seq,status:'OPEN',ready:true,invoiceUrl:'https://shop.example.test/invoices/secret'+seq,reserveInventoryUntil:input.reserveInventoryUntil.toISOString(),
   completedAt:null,taxesIncluded:this.taxesIncluded,tags:['group-delivery','group:'+input.groupPublicId,draftReferenceTag(input.reference)],currency:'ILS',
   totalAgorot:subtotal+ship.agorot+tax,subtotalAgorot:subtotal,taxAgorot:tax,shippingAgorot:ship.agorot,shippingLine:ship,lines,linesTruncated:false,order:null};
 }
 async createDraft(input:DraftInvoiceInput){
  this.calls.push({op:'create',input});
  const mode=this.create.shift()??'ok';
  if(mode==='reject')return {state:'REJECTED' as const,code:'DRAFT_REJECTED',fields:['lineItems']};
  if(mode==='not-executed')throw new ShopifyDraftOrderError('NOT_EXECUTED','draftOrderCreate');
  if(mode==='scope')throw new ShopifyDraftOrderError('SCOPE_MISSING','accessScopes');
  if(mode==='timeout-before')throw new ShopifyDraftOrderError('TIMEOUT','draftOrderCreate');
  const draft=this.build(input);this.drafts.set(draft.id,{snap:draft,deleted:false});
  if(mode==='timeout-twice'){const second=this.build(input);this.drafts.set(second.id,{snap:second,deleted:false});}
  if(mode==='timeout-after'||mode==='timeout-twice')throw new ShopifyDraftOrderError('TIMEOUT','draftOrderCreate');
  return {state:'CREATED' as const,draft:structuredClone(draft)};
 }
 async draft(id:string){
  this.calls.push({op:'read'});
  if(this.read.shift()==='down')throw new ShopifyDraftOrderError('NETWORK','draftOrder');
  const d=this.drafts.get(id);return d&&!d.deleted?structuredClone(d.snap):null;
 }
 async findDraftByReference(reference:string){
  this.calls.push({op:'find'});
  const found=this.live().filter(d=>d.snap.tags.includes(draftReferenceTag(reference)));
  if(found.length>1)throw new ShopifyDraftOrderError('MULTIPLE_MATCHES','draftOrders');
  return found[0]?structuredClone(found[0].snap):null;
 }
 async deleteDraft(id:string){
  this.calls.push({op:'delete'});
  const mode=this.remove.shift()??'ok',d=this.drafts.get(id);
  if(mode==='timeout-before')throw new ShopifyDraftOrderError('TIMEOUT','draftOrderDelete');
  if(!d||d.deleted)return {state:'REFUSED' as const,code:'NOT_FOUND' as const};
  if(d.snap.status==='COMPLETED')return {state:'REFUSED' as const,code:'COMPLETED' as const};
  if(mode==='refuse')return {state:'REFUSED' as const,code:'CHECKOUT_IN_PROGRESS' as const};
  d.deleted=true;
  if(mode==='timeout-after')throw new ShopifyDraftOrderError('TIMEOUT','draftOrderDelete');
  return {state:'DELETED' as const};
 }
 async ordersByReference(reference:string){
  this.calls.push({op:'orders'});
  return this.orders.filter(o=>o.tags.includes(draftReferenceTag(reference))).map(({tags,...o})=>({...o}));
 }
 // A customer completes the checkout of a draft (Shopify copies the draft's tags to the order).
 pay(id:string,o:Partial<Order>={}){
  const d=this.drafts.get(id)!;const n=++seq;
  // Default: one successful checkout SALE for the full total through the accepted test gateway.
  const order:Order={id:'gid://shopify/Order/'+n,name:'#'+n,financialStatus:'PAID',cancelledAt:null,totalAgorot:d.snap.totalAgorot,outstandingAgorot:0n,test:false,
   transactions:[tx({agorot:o.totalAgorot??d.snap.totalAgorot,test:o.test??false})],transactionsTruncated:false,...o};
  d.snap={...d.snap,status:'COMPLETED',completedAt:new Date().toISOString(),order};
  this.orders.push({id:order.id,name:order.name,financialStatus:order.financialStatus,cancelledAt:order.cancelledAt,totalAgorot:order.totalAgorot,test:order.test,sourceName:'shopify_draft_order',
   transactions:order.transactions,transactionsTruncated:order.transactionsTruncated,tags:[...d.snap.tags]});
  return order;
 }
}
