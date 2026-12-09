// Shopify Draft Order invoices for approved groups (Step 3 of the Draft Orders integration: the service layer only; no
// route, page, timer or theme change uses it yet). Storage: migrations/030_member_draft_orders.sql. Shopify boundary:
// src/shopify-draft-orders.ts. Off unless DRAFT_INVOICES_ENABLED=true.
//
// Flow: after the owner approves a group (payment mode NONE), the owner issues one invoice per participating order.
//  1. Claim (one transaction under the coordination lock): every eligibility rule is checked and a CREATING row with a
//     fresh unique reference is written BEFORE Shopify is called. A second request finds the live row and sends nothing.
//  2. draftOrderCreate with the order's variants and quantities (Shopify prices them now), one fixed custom shipping line
//     and the tag gd-draft-<reference>. A definitive refusal ends the row FAILED; an ambiguous answer leaves it CREATING
//     and the draft is looked up by its exact tag (never created a second time).
//  3. The created draft is checked against the order: Shopify's current product subtotal must equal the approved cart
//     total, the custom shipping line and the expected total must match, prices include VAT. Any difference puts the
//     row in REVIEW for the owner and the invoice URL is not kept or shown.
//  4. Payment is recorded only from a fresh read of the draft (COMPLETED, its order PAID, not cancelled, nothing
//     outstanding, the expected total). In the same transaction: the invoice becomes PAID, one SHOPIFY_CHECKOUT payment
//     record is written and the order is LOCKED. A repeated or concurrent reconciliation changes nothing.
//  5. pay_by is our payment deadline and is never extended here. Once it passes, the draft is deleted (DELETING, then
//     DELETED). reserve_until (Shopify's reserveInventoryUntil) only holds stock: its expiry never closes or hides an
//     invoice. A payment found while deleting is recorded, never ignored.
// Never logged, audited or put into an error: the invoice URL, contact details or cart contents.
import {randomBytes,randomUUID} from 'node:crypto';
import type {Database,Queryable} from './db.js';
import {ApiError,publicId} from './domain.js';
import {ACTIVE_MEMBER_STATUS,type Groups} from './groups.js';
import {auditStrict,type AuditAction} from './audit.js';
import {draftReferenceTag,ShopifyDraftOrderError,type DraftOrderGateway,type DraftSnapshot} from './shopify-draft-orders.js';

export interface DraftInvoicesConfig {
 state:'DISABLED'|'ENABLED'|'MISCONFIGURED';
 problems:string[];
 /** Default payment window (pay_by) in hours; the owner can give an explicit deadline instead. */
 payHours:number;
 /** Shopify stock hold (reserveInventoryUntil) in hours, capped at pay_by. DO-1 verified holds of 15 minutes and 2 hours only. */
 reserveHours:number;
 /** Development stores only: accept Shopify test orders as payment. Always false in production. */
 acceptTestOrders:boolean;
 /** Present only when state is ENABLED. */
 shopify?:{clientId:string;clientSecret:string;version:string};
}
export function draftInvoicesConfig(env:NodeJS.ProcessEnv,production:boolean):DraftInvoicesConfig{
 const flag=env.DRAFT_INVOICES_ENABLED?.trim().toLowerCase(),problems:string[]=[];
 const hours=(key:string,fallback:number,min:number,max:number)=>{
  const text=env[key]?.trim(),value=text?Number(text):fallback;
  if(Number.isInteger(value)&&value>=min&&value<=max)return value;
  problems.push(key+' must be an integer between '+min+' and '+max+'.');return fallback;
 };
 const payHours=hours('DRAFT_INVOICE_PAY_HOURS',48,1,336),reserveHours=hours('DRAFT_INVOICE_RESERVE_HOURS',2,1,48);
 const testText=env.DRAFT_INVOICE_ACCEPT_TEST_ORDERS?.trim().toLowerCase();
 if(testText&&!['true','false'].includes(testText))problems.push('DRAFT_INVOICE_ACCEPT_TEST_ORDERS must be true or false.');
 if(testText==='true'&&production)problems.push('DRAFT_INVOICE_ACCEPT_TEST_ORDERS cannot be true in production.');
 const acceptTestOrders=testText==='true'&&!production;
 const base={payHours,reserveHours,acceptTestOrders};
 if(!flag||['false','0','off','no'].includes(flag))return {state:'DISABLED',problems:[],...base,acceptTestOrders:false};
 if(!['true','1','on','yes'].includes(flag))return {state:'MISCONFIGURED',problems:['DRAFT_INVOICES_ENABLED must be true or false.'],...base};
 // Same Dev Dashboard app credentials as Shopify orders (client credentials grant); the app also needs write_draft_orders,
 // which the client checks before every mutation (fails closed).
 const clientId=env.SHOPIFY_CLIENT_ID?.trim()||'',clientSecret=env.SHOPIFY_CLIENT_SECRET?.trim()||'',version=env.SHOPIFY_ADMIN_API_VERSION?.trim()||'2026-10';
 if(!/^[A-Za-z0-9_-]{8,100}$/.test(clientId))problems.push('SHOPIFY_CLIENT_ID is missing or invalid.');
 if(clientSecret.length<16||clientSecret.length>200||/\s/.test(clientSecret))problems.push('SHOPIFY_CLIENT_SECRET is missing or invalid.');
 if(!/^20\d\d-(01|04|07|10)$/.test(version))problems.push('SHOPIFY_ADMIN_API_VERSION is invalid.');
 if(problems.length)return {state:'MISCONFIGURED',problems,...base};
 return {state:'ENABLED',problems:[],...base,shopify:{clientId,clientSecret,version}};
}

export const SHIPPING_TITLE='משלוח קבוצתי';
export const SYSTEM_ACTOR='system:draft-invoices';
export const MAX_SHIPPING_AGOROT=100000;
const LIVE=['CREATING','OPEN','DELETING','REVIEW'];
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const VARIANT=/^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/;
const HOUR=3600000;
// The pay_by an owner may set: at least one hour and at most 14 days from now.
const MIN_PAY_MS=HOUR,MAX_PAY_MS=14*24*HOUR;
export type InvoiceStatus='CREATING'|'OPEN'|'PAID'|'DELETING'|'DELETED'|'FAILED'|'REVIEW';
export type InvoiceResult={invoiceId:string;memberId:string;status:InvoiceStatus;reviewCode:string|null;closeReason:string|null;created:boolean};
type Row={id:string;member_id:string;group_id:string;reference:string;status:InvoiceStatus;draft_order_id:string|null;amount_agorot:string;shipping_agorot:string;
 cart_fingerprint:string;pay_by:Date;reserve_until:Date;shopify_order_id:string|null;created_at:Date;updated_at:Date;review_code:string|null;close_reason:string|null;group_public_id:string};
type Paid={id:string;name:string;financialStatus:string;cancelledAt:string|null;totalAgorot:bigint;outstandingAgorot:bigint|null;test:boolean};
// Israel's calendar date of a moment (member_payment_records.received_on is a date).
const israelDay=(at:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jerusalem',year:'numeric',month:'2-digit',day:'2-digit'}).format(at);
const result=(row:Pick<Row,'id'|'member_id'|'status'|'review_code'|'close_reason'>,created=false):InvoiceResult=>
 ({invoiceId:row.id,memberId:row.member_id,status:row.status,reviewCode:row.review_code??null,closeReason:row.close_reason??null,created});

export class DraftInvoices {
 private now:()=>Date;
 private log:(line:string)=>void;
 private reference:()=>string;
 // A claimed request is sent within this window or not at all (NOT_SENT ends it FAILED).
 private sendWindowMs:number;
 // A CREATING row whose draft is still not found after this long goes to REVIEW (CREATE_UNCONFIRMED); never re-sent.
 private createGraceMs:number;
 constructor(private db:Database,private groups:Groups,private cfg:DraftInvoicesConfig,private gateway:DraftOrderGateway|null,
  deps:{now?:()=>Date;log?:(line:string)=>void;reference?:()=>string;sendWindowMs?:number;createGraceMs?:number}={}){
  this.now=deps.now??(()=>new Date());
  this.log=deps.log??(line=>console.info(line));
  this.reference=deps.reference??(()=>randomBytes(12).toString('hex'));
  this.sendWindowMs=deps.sendWindowMs??30000;
  this.createGraceMs=deps.createGraceMs??15*60000;
 }
 get enabled(){return this.cfg.state==='ENABLED'&&this.gateway!==null;}
 private requireEnabled(){if(!this.enabled)throw new ApiError(503,'INVOICES_DISABLED','חשבוניות התשלום של Shopify אינן פעילות.');}
 // Reconciliation, deadlines and cancellation of invoices that already exist keep working while a gateway is configured,
 // even if issuing new invoices was switched off afterwards (a payable invoice must still be closed at its deadline).
 private requireGateway():DraftOrderGateway{
  if(!this.gateway)throw new ApiError(503,'INVOICES_DISABLED','חשבוניות התשלום של Shopify אינן פעילות.');
  return this.gateway;
 }
 private note(row:{id:string},event:string){this.log('Draft invoice '+row.id+' '+event);}
 private audit(db:Queryable,row:Row,action:AuditAction,actor:string,extra:{result?:'OK'|'FAILED';previous?:string|null;next?:string|null;detail?:string|null;amount?:number|null}={}){
  return auditStrict(db,{action,actor,target:row.group_public_id,subject:row.member_id,result:extra.result??'OK',previousStatus:extra.previous??null,newStatus:extra.next??null,
   detail:extra.detail??null,amountAgorot:extra.amount??null});
 }
 private async row(db:Queryable,id:string,lock=false):Promise<Row|undefined>{
  return (await db.query('SELECT d.*,g.public_id AS group_public_id FROM member_draft_orders d JOIN delivery_groups g ON g.id=d.group_id WHERE d.id=$1'+(lock?' FOR UPDATE OF d':''),[id])).rows[0];
 }
 // One UPDATE per transition; the database trigger enforces the allowed graph and the frozen fields.
 private async move(db:Queryable,row:Row,status:InvoiceStatus,set:Record<string,unknown>,actor:string,action:AuditAction,detail?:string|null){
  const fields:Record<string,unknown>={...set,status,updated_at:this.now()};
  const keys=Object.keys(fields);
  const next=(await db.query('UPDATE member_draft_orders SET '+keys.map((k,i)=>k+'=$'+(i+2)).join(',')+' WHERE id=$1 RETURNING *',[row.id,...Object.values(fields)])).rows[0];
  await this.audit(db,row,action,actor,{previous:row.status,next:status,detail:detail??(fields.review_code as string)??(fields.close_reason as string)??null,amount:Number(row.amount_agorot)});
  this.note(row,row.status+'->'+status+(detail?' '+detail:''));
  return {...row,...next,group_public_id:row.group_public_id} as Row;
 }

 // ---------- Owner: issue ----------
 private options(body:any){
  const shipping=body?.shippingAgorot;
  if(!Number.isSafeInteger(shipping)||shipping<0||shipping>MAX_SHIPPING_AGOROT)throw new ApiError(400,'INVALID_INVOICE_REQUEST','דמי המשלוח אינם תקינים.');
  const now=this.now().getTime();
  let payBy=now+this.cfg.payHours*HOUR;
  if(body?.payBy!==undefined&&body?.payBy!==null){
   const at=typeof body.payBy==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(body.payBy)?Date.parse(body.payBy):NaN;
   if(!Number.isFinite(at)||at<now+MIN_PAY_MS||at>now+MAX_PAY_MS)throw new ApiError(400,'INVALID_INVOICE_REQUEST','מועד התשלום חייב להיות בין שעה ל־14 ימים מעכשיו.');
   payBy=at;
  }
  // The stock hold never outlasts the payment deadline (migration 030 enforces it too).
  const reserveUntil=Math.min(payBy,now+this.cfg.reserveHours*HOUR);
  return {shipping:BigInt(shipping),payBy:new Date(payBy),reserveUntil:new Date(reserveUntil)};
 }
 // Every rule that decides whether an order may get an invoice now; must run inside groups.locked() with the member row
 // locked. Returns the order's live invoice when it already has one (the claim is then a no-op).
 private async eligible(db:Queryable,group:any,memberId:string){
  if(group.status!=='APPROVED'||group.operational_status==='COMPLETED')throw new ApiError(409,'INVOICE_NOT_ALLOWED','חשבונית נשלחת רק לקבוצה מאושרת שהמשלוח שלה לא הושלם.');
  if(group.payment_mode!=='NONE')throw new ApiError(409,'INVOICE_NOT_ALLOWED','בקבוצה עם כרטיס אשראי התשלום מתבצע במערכת עצמה.');
  const member=(await db.query('SELECT id,status,order_state,pledged_total_agorot,cart_snapshot,md5(cart_snapshot::text) AS fingerprint FROM group_members WHERE id=$1 AND group_id=$2 FOR UPDATE',[memberId,group.id])).rows[0];
  if(!member)throw new ApiError(404,'MEMBER_NOT_FOUND','הלקוח לא נמצא בקבוצה הזאת.');
  // Never twice for a paid order, whatever the indexes say: a PAID invoice (even one whose payment record was later
  // voided) or an active payment record of any method blocks every new invoice.
  if((await db.query("SELECT 1 FROM member_draft_orders WHERE member_id=$1 AND status='PAID' UNION ALL SELECT 1 FROM member_payment_records WHERE member_id=$1 AND voided_at IS NULL LIMIT 1",[member.id])).rows.length)
   throw new ApiError(409,'ORDER_ALREADY_PAID','להזמנה הזו כבר נרשם תשלום.');
  const live=(await db.query('SELECT d.*,$2::text AS group_public_id FROM member_draft_orders d WHERE d.member_id=$1 AND d.status=ANY($3) ORDER BY d.created_at DESC LIMIT 1',[member.id,group.public_id,LIVE])).rows[0] as Row|undefined;
  if(live)return {member,live};
  if(member.status!==ACTIVE_MEMBER_STATUS)throw new ApiError(409,'INVOICE_NOT_ALLOWED','ההזמנה אינה פעילה.');
  if(member.order_state!=='OPEN')throw new ApiError(409,'INVOICE_NOT_ALLOWED','ההזמנה נעולה (שולמה או נמסרה).');
  const lines=Array.isArray(member.cart_snapshot)?member.cart_snapshot:[];
  if(!lines.length||lines.length>50||!lines.every((l:any)=>VARIANT.test(String(l?.variantId))&&Number.isSafeInteger(l?.quantity)&&l.quantity>=1&&l.quantity<=999)
   ||new Set(lines.map((l:any)=>l.variantId)).size!==lines.length||!(BigInt(member.pledged_total_agorot)>0n))
   throw new ApiError(409,'INVOICE_NOT_ALLOWED','סל ההזמנה אינו תקין לחשבונית.');
  return {member,live:undefined};
 }
 /** Owner: one invoice for one order of an approved group. Idempotent while the order has a live invoice. */
 async issue(groupId:string,memberId:string,body:any,actor:string):Promise<InvoiceResult>{
  this.requireEnabled();
  const target=publicId(groupId);
  if(typeof memberId!=='string'||!UUID.test(memberId))throw new ApiError(404,'MEMBER_NOT_FOUND','הלקוח לא נמצא בקבוצה הזאת.');
  const options=this.options(body);
  const claimed=await this.groups.locked(async db=>{
   const group=(await db.query('SELECT * FROM delivery_groups WHERE public_id=$1',[target])).rows[0];
   if(!group)throw new ApiError(404,'GROUP_NOT_FOUND','הקבוצה לא נמצאה.');
   const {member,live}=await this.eligible(db,group,memberId);
   if(live){
    if(BigInt(live.shipping_agorot)!==options.shipping)throw new ApiError(409,'SHIPPING_DIFFERS','דמי המשלוח חייבים להיות זהים לחשבוניות האחרות בקבוצה.');
    return {row:live,created:false,lines:[],areaName:''};
   }
   // One shipping amount per group: every invoice that exists or may still be paid uses the same one.
   const other=(await db.query("SELECT DISTINCT shipping_agorot FROM member_draft_orders WHERE group_id=$1 AND status<>'FAILED'",[group.id])).rows;
   if(other.some((r:any)=>BigInt(r.shipping_agorot)!==options.shipping))throw new ApiError(409,'SHIPPING_DIFFERS','דמי המשלוח חייבים להיות זהים לחשבוניות האחרות בקבוצה.');
   const at=this.now(),id=randomUUID(),products=BigInt(member.pledged_total_agorot);
   if(options.payBy.getTime()<=at.getTime()||options.reserveUntil.getTime()<=at.getTime())throw new ApiError(400,'INVALID_INVOICE_REQUEST','מועד התשלום עבר.');
   const row=(await db.query(`INSERT INTO member_draft_orders(id,member_id,group_id,reference,status,amount_agorot,shipping_agorot,cart_fingerprint,pay_by,reserve_until,created_by,created_at,updated_at)
    VALUES($1,$2,$3,$4,'CREATING',$5,$6,$7,$8,$9,$10,$11,$11) RETURNING *`,[id,member.id,group.id,this.reference(),(products+options.shipping).toString(),options.shipping.toString(),member.fingerprint,
    options.payBy,options.reserveUntil,actor,at])).rows[0];
   const full={...row,group_public_id:group.public_id} as Row;
   await this.audit(db,full,'member.invoice_create',actor,{next:'CREATING',amount:Number(row.amount_agorot)});
   return {row:full,created:true,lines:member.cart_snapshot.map((l:any)=>({variantId:String(l.variantId),quantity:Number(l.quantity)})),areaName:String(group.area_name)};
  });
  if(!claimed.created){
   // A retry of an issue whose draft was never confirmed resolves it (by its tag) instead of sending again.
   return result(claimed.row.status==='CREATING'?await this.resolveCreating(claimed.row):claimed.row);
  }
  this.note(claimed.row,'CREATING');
  return result(await this.send(claimed.row,claimed.lines,claimed.areaName),true);
 }
 private async send(row:Row,lines:{variantId:string;quantity:number}[],areaName:string):Promise<Row>{
  const gateway=this.requireGateway();
  let outcome;
  try{
   outcome=await gateway.createDraft({reference:row.reference,groupPublicId:row.group_public_id,areaName:areaName.slice(0,80)||'-',lines,
    shipping:{title:SHIPPING_TITLE,agorot:BigInt(row.shipping_agorot)},reserveInventoryUntil:new Date(row.reserve_until)},new Date(row.created_at).getTime()+this.sendWindowMs);
  }catch(error){
   // Definitive (nothing was executed): AUTH, NOT_EXECUTED, NOT_SENT, SCOPE_MISSING. Anything else may have created
   // the draft: it stays CREATING and is looked up by its tag (never sent again).
   if(error instanceof ShopifyDraftOrderError&&!error.ambiguous&&error.kind!=='MULTIPLE_MATCHES')return this.fail(row,'SHOPIFY_'+error.kind);
   this.note(row,'create ambiguous '+(error instanceof ShopifyDraftOrderError?error.kind:'UNKNOWN'));
   return this.resolveCreating(row);
  }
  if(outcome.state==='REJECTED')return this.fail(row,outcome.code);
  return this.settleCreated(row.id,outcome.draft);
 }
 private fail(row:Row,reason:string){
  return this.groups.locked(async db=>{
   const current=(await this.row(db,row.id,true))!;
   if(current.status!=='CREATING')return current;
   return this.move(db,current,'FAILED',{closed_at:this.now(),close_reason:reason.slice(0,40)},SYSTEM_ACTOR,'member.invoice_failed');
  });
 }
 /** A CREATING row: find its draft by the exact reference tag. Never creates. */
 private async resolveCreating(row:Row):Promise<Row>{
  const gateway=this.requireGateway();
  let draft:DraftSnapshot|null;
  try{draft=await gateway.findDraftByReference(row.reference);}
  catch(error){
   if(error instanceof ShopifyDraftOrderError&&error.kind==='MULTIPLE_MATCHES')return this.review(row.id,'MULTIPLE_DRAFTS',['CREATING']);
   this.note(row,'lookup unavailable');return (await this.row(this.db,row.id))!;
  }
  if(draft)return this.settleCreated(row.id,draft);
  if(this.now().getTime()-new Date(row.created_at).getTime()>=this.createGraceMs)return this.review(row.id,'CREATE_UNCONFIRMED',['CREATING']);
  return (await this.row(this.db,row.id))!;
 }
 private review(id:string,code:string,from:InvoiceStatus[],set:Record<string,unknown>={}){
  return this.groups.locked(async db=>{
   const current=(await this.row(db,id,true))!;
   // Already waiting for the owner with the same reason: nothing to write (a sweep repeats this every time).
   if(!from.includes(current.status)||(current.status==='REVIEW'&&current.review_code===code))return current;
   return this.move(db,current,'REVIEW',{review_code:code,invoice_url:null,...set},SYSTEM_ACTOR,'member.invoice_review');
  });
 }
 // The created draft against the claimed invoice: null when it matches exactly, otherwise the review code.
 private mismatch(row:Row,draft:DraftSnapshot,cart:{variantId:string;quantity:number}[]):string|null{
  const amount=BigInt(row.amount_agorot),shipping=BigInt(row.shipping_agorot);
  if(!draft.tags.includes(draftReferenceTag(row.reference)))return 'DRAFT_REFERENCE';
  if(draft.status==='COMPLETED'||draft.order)return 'DRAFT_STATE';
  if(draft.currency!=='ILS')return 'CURRENCY_MISMATCH';
  if(draft.linesTruncated||draft.lines.length!==cart.length||!cart.every(c=>draft.lines.some(l=>l.variantId===c.variantId&&l.quantity===c.quantity)))return 'LINES_MISMATCH';
  if(!draft.taxesIncluded)return 'TAX_MISMATCH';
  // Shopify's current prices must give exactly the approved cart total (the order's pledged total).
  if(draft.subtotalAgorot!==amount-shipping)return 'PRICE_MISMATCH';
  if(!draft.shippingLine||!draft.shippingLine.custom||draft.shippingLine.title!==SHIPPING_TITLE||draft.shippingLine.agorot!==shipping||draft.shippingAgorot!==shipping)return 'SHIPPING_MISMATCH';
  if(draft.totalAgorot!==amount)return 'TOTAL_MISMATCH';
  if(!draft.ready)return 'DRAFT_NOT_READY';
  if(!draft.invoiceUrl)return 'NO_INVOICE_URL';
  return null;
 }
 private settleCreated(id:string,draft:DraftSnapshot):Promise<Row>{
  return this.groups.locked(async db=>{
   const row=(await this.row(db,id,true))!;
   if(row.status!=='CREATING')return row;
   const member=(await db.query('SELECT status,order_state,pledged_total_agorot,cart_snapshot,md5(cart_snapshot::text) AS fingerprint FROM group_members WHERE id=$1 FOR UPDATE',[row.member_id])).rows[0];
   const group=(await db.query('SELECT status,operational_status FROM delivery_groups WHERE id=$1',[row.group_id])).rows[0];
   const cart=(Array.isArray(member.cart_snapshot)?member.cart_snapshot:[]).map((l:any)=>({variantId:String(l.variantId),quantity:Number(l.quantity)}));
   // The order or group changed between the claim and Shopify's answer: the owner decides (the URL is not kept).
   const changed=member.fingerprint!==row.cart_fingerprint||BigInt(member.pledged_total_agorot)!==BigInt(row.amount_agorot)-BigInt(row.shipping_agorot)
    ||member.status!==ACTIVE_MEMBER_STATUS||member.order_state!=='OPEN'||group.status!=='APPROVED'||group.operational_status==='COMPLETED';
   const code=changed?'ORDER_CHANGED':this.mismatch(row,draft,cart);
   if((await db.query('SELECT 1 FROM member_draft_orders WHERE draft_order_id=$1 AND id<>$2',[draft.id,row.id])).rows.length)
    return this.move(db,row,'REVIEW',{review_code:'DRAFT_ID_IN_USE'},SYSTEM_ACTOR,'member.invoice_review');
   if(code)return this.move(db,row,'REVIEW',{review_code:code,draft_order_id:draft.id},SYSTEM_ACTOR,'member.invoice_review');
   return this.move(db,row,'OPEN',{draft_order_id:draft.id,invoice_url:draft.invoiceUrl,opened_at:this.now()},SYSTEM_ACTOR,'member.invoice_open');
  });
 }

 // ---------- Reconciliation ----------
 /** Brings one invoice up to date with Shopify: resolves a creation, records a verified payment, enforces pay_by. */
 async resolve(invoiceId:string):Promise<InvoiceResult>{
  if(typeof invoiceId!=='string'||!UUID.test(invoiceId))throw new ApiError(404,'INVOICE_NOT_FOUND','החשבונית לא נמצאה.');
  this.requireGateway();
  const row=await this.row(this.db,invoiceId);
  if(!row)throw new ApiError(404,'INVOICE_NOT_FOUND','החשבונית לא נמצאה.');
  return result(await this.advance(row));
 }
 private async advance(row:Row):Promise<Row>{
  if(row.status==='CREATING')return this.resolveCreating(row);
  if(!LIVE.includes(row.status)||!row.draft_order_id)return row;
  const gateway=this.requireGateway();
  let draft:DraftSnapshot|null;
  try{draft=await gateway.draft(row.draft_order_id);}
  catch{this.note(row,'read unavailable');return row;}
  if(draft===null)return this.missing(row);
  if(draft.status==='COMPLETED'&&draft.order)
   return this.settlePayment(row.id,{id:draft.order.id,name:draft.order.name,financialStatus:draft.order.financialStatus,cancelledAt:draft.order.cancelledAt,
    totalAgorot:draft.order.totalAgorot,outstandingAgorot:draft.order.outstandingAgorot,test:draft.order.test});
  // The draft exists and is unpaid. Only pay_by closes it (reserve_until never does); the deadline is never moved here.
  if(row.status==='OPEN'&&this.now().getTime()>=new Date(row.pay_by).getTime())return this.close(row,'PAY_BY_PASSED',SYSTEM_ACTOR);
  if(row.status==='DELETING')return this.attemptDelete(row);
  return row;
 }
 // The draft is gone. A completed draft is never deleted, so this is a deletion; its tag is still checked on orders in
 // case a checkout finished around it (DO-1 saw none, but it is never assumed).
 private async missing(row:Row):Promise<Row>{
  const gateway=this.requireGateway();
  let orders;
  try{orders=await gateway.ordersByReference(row.reference);}
  catch(error){
   if(error instanceof ShopifyDraftOrderError&&error.kind==='MULTIPLE_MATCHES')return this.review(row.id,'MULTIPLE_ORDERS',['OPEN','DELETING','REVIEW']);
   this.note(row,'order lookup unavailable');return row;
  }
  const live=orders.filter(o=>o.cancelledAt===null);
  if(live.length>1)return this.review(row.id,'MULTIPLE_ORDERS',['OPEN','DELETING','REVIEW']);
  const order=live[0]??orders[0];
  if(order)return this.settlePayment(row.id,{...order,outstandingAgorot:null});
  if(row.status==='DELETING')return this.groups.locked(async db=>{
   const current=(await this.row(db,row.id,true))!;
   if(current.status!=='DELETING')return current;
   const reason=this.now().getTime()>=new Date(current.pay_by).getTime()?'PAY_BY_PASSED':'CANCELLED';
   return this.move(db,current,'DELETED',{invoice_url:null,closed_at:this.now(),close_reason:reason},SYSTEM_ACTOR,'member.invoice_closed');
  });
  // Deleted in Shopify by someone else: the owner looks at it (no new invoice while it is live).
  return this.review(row.id,'DRAFT_MISSING',['OPEN','REVIEW'],{invoice_url:null});
 }
 private payProblem(row:Row,order:Paid):string|null{
  if(order.test&&!this.cfg.acceptTestOrders)return 'TEST_ORDER';
  if(order.cancelledAt!==null)return 'ORDER_CANCELLED';
  if(order.financialStatus!=='PAID'||(order.outstandingAgorot!==null&&order.outstandingAgorot!==0n))return 'ORDER_NOT_PAID';
  if(order.totalAgorot!==BigInt(row.amount_agorot))return 'PAID_TOTAL_MISMATCH';
  return null;
 }
 // Records a verified payment: invoice PAID, one SHOPIFY_CHECKOUT payment record, order LOCKED; one transaction, under
 // the coordination lock with the member row locked (serialized with attestPayment and every other reconciliation).
 private settlePayment(id:string,order:Paid):Promise<Row>{
  return this.groups.locked(async db=>{
   const row=(await this.row(db,id,true))!;
   if(row.status==='PAID'){
    if(row.shopify_order_id!==order.id){
     await this.audit(db,row,'member.invoice_review',SYSTEM_ACTOR,{result:'FAILED',detail:'SECOND_ORDER',amount:Number(order.totalAgorot)});
     this.note(row,'second order after PAID');
    }
    return row;
   }
   if(!LIVE.includes(row.status)){
    // Final rows never change; a payment found for one is reported for the owner.
    await this.audit(db,row,'member.invoice_review',SYSTEM_ACTOR,{result:'FAILED',detail:'PAID_AFTER_'+row.status,amount:Number(order.totalAgorot)});
    this.note(row,'payment after '+row.status);return row;
   }
   let problem=this.payProblem(row,order);
   const member=(await db.query('SELECT id,status,order_state,md5(cart_snapshot::text) AS fingerprint FROM group_members WHERE id=$1 FOR UPDATE',[row.member_id])).rows[0];
   if(!problem&&(await db.query("SELECT 1 FROM member_payment_records WHERE member_id=$1 AND voided_at IS NULL UNION ALL SELECT 1 FROM member_draft_orders WHERE member_id=$1 AND status='PAID' AND id<>$2 LIMIT 1",[row.member_id,row.id])).rows.length)problem='DUPLICATE_PAYMENT';
   if(!problem&&member.status!==ACTIVE_MEMBER_STATUS)problem='ORDER_WITHDRAWN';
   if(!problem&&member.fingerprint!==row.cart_fingerprint)problem='ORDER_CHANGED';
   const used=(await db.query('SELECT 1 FROM member_draft_orders WHERE shopify_order_id=$1 AND id<>$2',[order.id,row.id])).rows.length>0;
   if(used)problem='ORDER_ID_IN_USE';
   // An order id, once stored, never changes: a different order for the same invoice is the owner's to resolve.
   const other=row.shopify_order_id!==null&&row.shopify_order_id!==order.id;
   if(other)problem='ORDER_MISMATCH';
   if(problem){
    // The money may be real: the order id is kept for the owner (unless another invoice holds it) and the URL is hidden.
    const set:Record<string,unknown>={review_code:problem,invoice_url:null};
    if(!used&&row.shopify_order_id===null)set.shopify_order_id=order.id;
    if(row.status==='REVIEW'&&row.review_code===problem&&!('shopify_order_id' in set))return row;
    return this.move(db,row,'REVIEW',set,SYSTEM_ACTOR,'member.invoice_review');
   }
   const at=this.now();
   const paid=await this.move(db,row,'PAID',{shopify_order_id:order.id,invoice_url:null,paid_at:at,closed_at:at,close_reason:'PAID',review_code:null},SYSTEM_ACTOR,'member.invoice_paid',
    row.status==='DELETING'?'PAID_WHILE_DELETING':'PAID');
   await db.query(`INSERT INTO member_payment_records(id,member_id,group_id,amount_agorot,method,received_on,reference,cart_fingerprint,attested_by)
    VALUES($1,$2,$3,$4,'SHOPIFY_CHECKOUT',$5,$6,$7,$8)`,[randomUUID(),row.member_id,row.group_id,row.amount_agorot,israelDay(at),order.name.slice(0,60),row.cart_fingerprint,SYSTEM_ACTOR]);
   if(member.order_state==='OPEN')await db.query("UPDATE group_members SET order_state='LOCKED',locked_at=$2,locked_reason='PAID_EXTERNAL',updated_at=$2 WHERE id=$1",[row.member_id,at]);
   return paid;
  });
 }
 // Deletion intent first (DELETING, URL hidden), then draftOrderDelete; a later reconciliation finishes it.
 private async close(row:Row,reason:'PAY_BY_PASSED'|'OWNER_CANCELLED',actor:string):Promise<Row>{
  const deleting=await this.groups.locked(async db=>{
   const current=(await this.row(db,row.id,true))!;
   if(current.status!=='OPEN'&&current.status!=='REVIEW')return current;
   if(!current.draft_order_id)return current;
   return this.move(db,current,'DELETING',{invoice_url:null,review_code:null},actor,'member.invoice_delete',reason);
  });
  return deleting.status==='DELETING'?this.attemptDelete(deleting):deleting;
 }
 private async attemptDelete(row:Row):Promise<Row>{
  const gateway=this.requireGateway();
  let outcome:{state:string;code?:string}|null=null;
  try{outcome=await gateway.deleteDraft(row.draft_order_id!,this.now().getTime()+this.sendWindowMs);}
  catch(error){this.note(row,'delete '+(error instanceof ShopifyDraftOrderError?error.kind:'UNKNOWN'));}
  // Deleted, refused or unknown: the next step always comes from a fresh read (a refusal may mean it was just paid).
  let draft:DraftSnapshot|null;
  try{draft=await gateway.draft(row.draft_order_id!);}
  catch{this.note(row,'read after delete unavailable');return row;}
  if(draft===null)return this.missing(row);
  if(draft.status==='COMPLETED'&&draft.order)return this.settlePayment(row.id,{id:draft.order.id,name:draft.order.name,financialStatus:draft.order.financialStatus,
   cancelledAt:draft.order.cancelledAt,totalAgorot:draft.order.totalAgorot,outstandingAgorot:draft.order.outstandingAgorot,test:draft.order.test});
  this.note(row,'delete '+(outcome?.state==='REFUSED'?'refused '+outcome.code:'not confirmed'));
  return row;
 }
 /** Owner: cancel a live invoice (its draft is deleted). A payment that already happened is recorded instead. */
 async cancel(invoiceId:string,body:any,actor:string):Promise<InvoiceResult>{
  if(body?.confirm!==true)throw new ApiError(400,'INVALID_INVOICE_REQUEST','נדרש אישור מפורש לביטול החשבונית.');
  if(typeof invoiceId!=='string'||!UUID.test(invoiceId))throw new ApiError(404,'INVOICE_NOT_FOUND','החשבונית לא נמצאה.');
  const gateway=this.requireGateway();
  let row=await this.row(this.db,invoiceId);
  if(!row)throw new ApiError(404,'INVOICE_NOT_FOUND','החשבונית לא נמצאה.');
  row=await this.advance(row);
  if(row.status==='CREATING')throw new ApiError(409,'INVOICE_PENDING','יצירת החשבונית עוד לא אושרה ב־Shopify. נסו שוב בעוד כמה דקות.');
  if(row.status==='REVIEW'&&!row.draft_order_id){
   // Never confirmed: one more exact lookup; with no draft it ends FAILED, otherwise its draft is deleted below.
   let draft:DraftSnapshot|null;
   try{draft=await gateway.findDraftByReference(row.reference);}
   catch{throw new ApiError(503,'INVOICES_DISABLED','לא ניתן לבדוק את החשבונית ב־Shopify כרגע.');}
   const found=draft;
   row=await this.groups.locked(async db=>{
    const current=(await this.row(db,row!.id,true))!;
    if(current.status!=='REVIEW'||current.draft_order_id)return current;
    if(!found)return this.move(db,current,'FAILED',{closed_at:this.now(),close_reason:'OWNER_CANCELLED',review_code:null},actor,'member.invoice_failed');
    if((await db.query('SELECT 1 FROM member_draft_orders WHERE draft_order_id=$1',[found.id])).rows.length)return current;
    return this.move(db,current,'REVIEW',{draft_order_id:found.id},actor,'member.invoice_review',current.review_code);
   });
   if(row.status==='REVIEW'&&row.draft_order_id)row=await this.advance(row);
  }
  if(row.status==='OPEN'||(row.status==='REVIEW'&&row.draft_order_id))row=await this.close(row,'OWNER_CANCELLED',actor);
  return result(row);
 }
 /** Every live invoice once (oldest first): creations, payments, deadlines and unfinished deletions. */
 async sweep(limit=200){
  this.requireGateway();
  const ids=(await this.db.query('SELECT id FROM member_draft_orders WHERE status=ANY($1) ORDER BY updated_at,id LIMIT $2',[LIVE,limit])).rows.map((r:any)=>r.id as string);
  const counts:Record<string,number>={};
  for(const id of ids){
   try{const row=await this.advance((await this.row(this.db,id))!);counts[row.status]=(counts[row.status]??0)+1;}
   catch{counts.ERROR=(counts.ERROR??0)+1;this.log('Draft invoice '+id+' sweep error');}
  }
  return {checked:ids.length,counts};
 }

 // ---------- Reads ----------
 // The invoice URL is shown only while the invoice is OPEN and before pay_by (a bearer link to pay).
 private payable(row:any){return row.status==='OPEN'&&row.invoice_url&&this.now().getTime()<new Date(row.pay_by).getTime()?row.invoice_url as string:null;}
 /** The authenticated customer's invoice for their order (latest), or null. No ids, contact details or draft data. */
 async memberInvoice(groupId:string,token:string){
  const proof=await this.groups.member(groupId,token);
  if(!this.enabled)return {invoice:null};
  const row=(await this.db.query("SELECT * FROM member_draft_orders WHERE member_id=$1 AND status IN ('OPEN','PAID','DELETING','DELETED','REVIEW') ORDER BY created_at DESC LIMIT 1",[proof.id])).rows[0];
  if(!row)return {invoice:null};
  const url=this.payable(row);
  const status=row.status==='PAID'?'PAID':url?'OPEN':row.status==='OPEN'||row.status==='REVIEW'?'PENDING':'CLOSED';
  return {invoice:{status,amountAgorot:Number(row.amount_agorot),shippingAgorot:Number(row.shipping_agorot),payBy:new Date(row.pay_by).toISOString(),
   ...(url?{invoiceUrl:url}:{}),...(row.status==='PAID'?{paidAt:new Date(row.paid_at).toISOString()}:{})}};
 }
 /** Owner: every invoice of a group, newest first per order; the URL only while it is payable (to copy it manually). */
 async groupInvoices(groupId:string){
  const group=(await this.db.query('SELECT id FROM delivery_groups WHERE public_id=$1',[publicId(groupId)])).rows[0];
  if(!group)throw new ApiError(404,'GROUP_NOT_FOUND','הקבוצה לא נמצאה.');
  const rows=(await this.db.query('SELECT * FROM member_draft_orders WHERE group_id=$1 ORDER BY member_id,created_at DESC',[group.id])).rows;
  return {enabled:this.enabled,invoices:rows.map((r:any)=>({invoiceId:r.id,memberId:r.member_id,status:r.status as InvoiceStatus,reviewCode:r.review_code,closeReason:r.close_reason,
   amountAgorot:Number(r.amount_agorot),shippingAgorot:Number(r.shipping_agorot),payBy:new Date(r.pay_by).toISOString(),reserveUntil:new Date(r.reserve_until).toISOString(),
   createdAt:new Date(r.created_at).toISOString(),paidAt:r.paid_at?new Date(r.paid_at).toISOString():null,shopifyOrderId:r.shopify_order_id,
   ...(this.payable(r)?{invoiceUrl:this.payable(r)}:{})}))};
 }
 /** Owner: issue invoices for every active, open, unpaid order of an approved group that has none yet (sequential). */
 async issueGroup(groupId:string,body:any,actor:string){
  this.requireEnabled();
  this.options(body);
  const group=(await this.db.query('SELECT id FROM delivery_groups WHERE public_id=$1',[publicId(groupId)])).rows[0];
  if(!group)throw new ApiError(404,'GROUP_NOT_FOUND','הקבוצה לא נמצאה.');
  const members=(await this.db.query("SELECT id FROM group_members WHERE group_id=$1 AND status=$2 ORDER BY created_at,id",[group.id,ACTIVE_MEMBER_STATUS])).rows;
  const results:(InvoiceResult|{memberId:string;error:string})[]=[];
  for(const m of members){
   try{results.push(await this.issue(groupId,m.id,body,actor));}
   catch(error){if(!(error instanceof ApiError)||error.code==='INVOICES_DISABLED'||error.code==='SHIPPING_DIFFERS'||error.code==='INVALID_INVOICE_REQUEST')throw error;results.push({memberId:m.id,error:error.code});}
  }
  return {results};
 }
}
