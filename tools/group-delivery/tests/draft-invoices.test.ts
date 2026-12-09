// Draft Order invoice service (src/draft-invoices.ts) on an on-disk PGlite database with the real migrations (001-018,
// 024, 030) and a fake Shopify Draft Orders gateway that keeps drafts and orders in memory and can answer ambiguously,
// refuse, or complete a checkout. Nothing reaches Shopify. All data is synthetic.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {tempDir} from './temp-db.js';
import {migrate,type Database,type Connection} from '../src/db.js';
import {Groups} from '../src/groups.js';
import {Orders} from '../src/orders.js';
import {hash} from '../src/domain.js';
import {DraftInvoices,draftInvoicesConfig,SHIPPING_TITLE,type DraftInvoicesConfig} from '../src/draft-invoices.js';
import {FakeShopify,V,HOUR,tx,TEST_GATEWAY,type Order} from './fake-draft-orders.js';

const ENABLED=draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'true',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:'test-client-secret-00000000',DRAFT_INVOICE_PAYMENT_GATEWAYS:'test-checkout'},false);

test('draft invoice configuration is off by default and fails closed',()=>{
 const off=draftInvoicesConfig({},true);
 assert.equal(off.state,'DISABLED');assert.equal(off.payHours,48);assert.equal(off.reserveHours,2);assert.equal(off.acceptTestOrders,false);assert.equal(off.shopify,undefined);
 assert.equal(draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'false',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:'test-client-secret-00000000'},true).state,'DISABLED');
 const noCredentials=draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'true'},true);
 assert.equal(noCredentials.state,'MISCONFIGURED');assert.equal(noCredentials.shopify,undefined);
 assert.equal(draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'maybe'},false).state,'MISCONFIGURED');
 const env={DRAFT_INVOICES_ENABLED:'true',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:'test-client-secret-00000000'};
 assert.equal(draftInvoicesConfig({...env,DRAFT_INVOICE_PAY_HOURS:'0'},false).state,'MISCONFIGURED');
 assert.equal(draftInvoicesConfig({...env,DRAFT_INVOICE_RESERVE_HOURS:'72'},false).state,'MISCONFIGURED');
 assert.equal(draftInvoicesConfig({...env,DRAFT_INVOICE_ACCEPT_TEST_ORDERS:'true'},true).state,'MISCONFIGURED','test orders are never accepted in production');
 assert.equal(draftInvoicesConfig({...env,DRAFT_INVOICE_ACCEPT_TEST_ORDERS:'true'},false).acceptTestOrders,true);
 const on=draftInvoicesConfig({...env,DRAFT_INVOICE_PAY_HOURS:'72'},true);
 assert.equal(on.state,'ENABLED');assert.equal(on.payHours,72);
 for(const problem of noCredentials.problems)assert.ok(!problem.includes('test-client-secret'));
});

test('Shopify Draft Order invoices',{timeout:300000},async t=>{
 const dir=await tempDir('fankee-invoices-db-');
 const engine=new PGlite(dir);
 let tail=Promise.resolve();
 async function acquire(){let release!:()=>void;const wait=tail;tail=new Promise<void>(r=>release=r);await wait;return release;}
 const raw=async(sql:string,values?:any[]):Promise<any>=>values?engine.query(sql,values):(await engine.exec(sql)).at(-1)||{rows:[]};
 const db:Database={async query(sql,values){const release=await acquire();try{return await raw(sql,values);}finally{release();}},async connect(){const release=await acquire();return {query:raw,release} as Connection;}};
 t.after(()=>engine.close());
 await migrate(db);
 const groups=new Groups(db,{threshold:10000n,expiryDays:7,standardRadius:20,areaSuggestionRadius:25},{validate:async()=>{throw Error('not used');}});
 const orders=new Orders(db,groups,{validate:async()=>{throw Error('not used');}});
 let clock=Date.now();
 const now=()=>new Date(clock);
 const logs:string[]=[];
 const make=(shopify:FakeShopify,cfg:DraftInvoicesConfig=ENABLED)=>new DraftInvoices(db,groups,cfg,shopify,{now,log:l=>logs.push(l)});
 const ACTOR='session:0123456789ab';
 const rows=async(sql:string,v:any[]=[])=>(await db.query(sql,v)).rows as any[];
 let n=0;
 // An approved group (payment mode NONE) and its orders. Contact details are synthetic and must never leave the database.
 async function group(members:{lines?:{variantId:string;quantity:number;unitAgorot:string}[];status?:string;locked?:boolean}[]=[{}],g:{status?:string;mode?:string;completed?:boolean;shipping?:number|null}={}){
  const id=randomUUID(),publicId=randomUUID();
  await db.query(`INSERT INTO delivery_groups(id,public_id,area_name,locality_key,threshold_agorot,pledged_total_agorot,status,expires_at,payment_mode,operational_status,completed_at)
   VALUES($1,$2,'אזור בדיקה','אזור בדיקה',10000,25000,$3,NOW()+INTERVAL '7 days',$4,$5,$6)`,[id,publicId,g.status??'APPROVED',g.mode??'NONE',g.completed?'COMPLETED':'NEW',g.completed?new Date():null]);
  // The group's stored shipping amount (migration 031); card groups never have one.
  const shipping=g.shipping===undefined?(g.mode&&g.mode!=='NONE'?null:1500):g.shipping;
  if(shipping!==null)await db.query("UPDATE delivery_groups SET invoice_shipping_agorot=$2,invoice_shipping_set_at=NOW(),invoice_shipping_set_by='session:test' WHERE id=$1",[id,shipping]);
  const out=[];
  for(const m of members){
   const memberId=randomUUID(),token=randomBytes(32).toString('hex'),i=++n;
   const lines=m.lines??[{variantId:V(11),quantity:2,unitAgorot:'12500'}];
   const total=lines.reduce((s,l)=>s+Number(l.unitAgorot)*l.quantity,0);
   await db.query(`INSERT INTO group_members(id,group_id,email,phone,locality_key,cart_snapshot,pledged_total_agorot,token_hash,status,order_state,locked_at,locked_reason)
    VALUES($1,$2,$3,$4,'אזור בדיקה',$5::jsonb,$6,$7,$8,$9,$10,$11)`,[memberId,id,'invoice.'+i+'@example.test','+97250555'+String(i).padStart(4,'0'),JSON.stringify(lines),
    m.status==='WITHDRAWN'?0:total,hash(token),m.status??'PLEDGED',m.locked?'LOCKED':'OPEN',m.locked?new Date():null,m.locked?'DELIVERED':null]);
   out.push({memberId,token,total});
  }
  return {id,publicId,members:out};
 }
 const invoice=async(id:string)=>(await rows('SELECT * FROM member_draft_orders WHERE id=$1',[id]))[0];
 const records=async(memberId:string)=>rows('SELECT * FROM member_payment_records WHERE member_id=$1',[memberId]);
 const member=async(memberId:string)=>(await rows('SELECT order_state,locked_reason FROM group_members WHERE id=$1',[memberId]))[0];
 const code=(c:string)=>(e:any)=>e?.code===c;

 await t.test('disabled by default: nothing is claimed or sent and no link is shown',async()=>{
  const shopify=new FakeShopify(),off=make(shopify,draftInvoicesConfig({},false)),{publicId,members:[m]}=await group();
  await assert.rejects(()=>off.issue(publicId,m.memberId,{},ACTOR),code('INVOICES_DISABLED'));
  await assert.rejects(()=>off.issueGroup(publicId,{},ACTOR),code('INVOICES_DISABLED'));
  assert.deepEqual(await off.memberInvoice(publicId,m.token),{invoice:null});
  assert.equal(shopify.calls.length,0);
  assert.equal((await rows('SELECT count(*)::int AS n FROM member_draft_orders WHERE member_id=$1',[m.memberId]))[0].n,0);
  const noGateway=new DraftInvoices(db,groups,ENABLED,null);
  assert.equal(noGateway.enabled,false);
  await assert.rejects(()=>noGateway.issue(publicId,m.memberId,{},ACTOR),code('INVOICES_DISABLED'));
 });

 await t.test('issue: claimed before Shopify, verified, OPEN; deadlines kept apart; no PII sent or logged',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),start=clock;
  const {publicId,members:[m]}=await group([{lines:[{variantId:V(11),quantity:2,unitAgorot:'12500'},{variantId:V(12),quantity:1,unitAgorot:'4990'}]}]);
  shopify.prices.set(V(12),4990n);
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.equal(out.status,'OPEN');assert.equal(out.created,true);
  const row=await invoice(out.invoiceId);
  assert.equal(Number(row.amount_agorot),25000+4990+1500);assert.equal(Number(row.shipping_agorot),1500);
  assert.equal(new Date(row.pay_by).getTime(),start+48*HOUR,'default payment window is 48 hours');
  assert.equal(new Date(row.reserve_until).getTime(),start+2*HOUR,'the stock hold is the configured 2 hours, not the payment window');
  assert.match(row.invoice_url,/^https:\/\//);assert.match(row.draft_order_id,/^gid:\/\/shopify\/DraftOrder\//);
  const sent=shopify.calls.find(c=>c.op==='create')!.input as DraftInvoiceInput;
  assert.deepEqual(sent.lines,[{variantId:V(11),quantity:2},{variantId:V(12),quantity:1}]);
  assert.deepEqual(sent.shipping,{title:SHIPPING_TITLE,agorot:1500n});assert.equal(sent.reference,row.reference);
  assert.equal(sent.reserveInventoryUntil.getTime(),start+2*HOUR);
  const wire=JSON.stringify(sent,(_k,v)=>typeof v==='bigint'?v.toString():v);
  assert.ok(!wire.includes('@')&&!wire.includes('+97250')&&!wire.includes('example.test'),'no contact details are sent to Shopify');
  // Customer and owner see the link while it is payable; the customer sees no ids.
  const mine=await service.memberInvoice(publicId,m.token) as any;
  assert.equal(mine.invoice.status,'OPEN');assert.equal(mine.invoice.invoiceUrl,row.invoice_url);assert.equal(mine.invoice.amountAgorot,31490);
  assert.ok(!JSON.stringify(mine).includes('gid://')&&!JSON.stringify(mine).includes(m.memberId));
  const list=await service.groupInvoices(publicId);
  assert.equal(list.invoices.length,1);assert.equal((list.invoices[0] as any).invoiceUrl,row.invoice_url);
  // Logs and audit: statuses, codes and amounts only.
  const audit=await rows("SELECT action,previous_status,new_status,detail FROM admin_audit WHERE subject=$1 ORDER BY at,new_status",[m.memberId]);
  assert.deepEqual(audit.map(a=>a.action),['member.invoice_create','member.invoice_open']);
  for(const text of [...logs,JSON.stringify(await rows('SELECT * FROM admin_audit WHERE subject=$1',[m.memberId]))])
   for(const secret of ['https://','invoices/','@example.test','+97250'])assert.ok(!text.includes(secret),'leaked '+secret+' in '+text);
 });

 await t.test('a retry finds the live invoice and sends nothing again',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  const first=await service.issue(publicId,m.memberId,{},ACTOR);
  const again=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.equal(again.invoiceId,first.invoiceId);assert.equal(again.created,false);
  const both=await Promise.all([service.issue(publicId,m.memberId,{},ACTOR),service.issueGroup(publicId,{},ACTOR)]);
  assert.equal(both[0].invoiceId,first.invoiceId);assert.equal((both[1].results[0] as any).invoiceId,first.invoiceId);
  assert.equal(shopify.count('create'),1);assert.equal(shopify.live().length,1);
 });

 await t.test('eligibility: only active, open, unpaid orders of an approved NONE group that is not completed',async()=>{
  const shopify=new FakeShopify(),service=make(shopify);
  for(const g of [{status:'THRESHOLD_REACHED'},{status:'OPEN'},{completed:true},{mode:'CARDCOM'}]){
   const {publicId,members:[m]}=await group([{}],g);
   await assert.rejects(()=>service.issue(publicId,m.memberId,{},ACTOR),code('INVOICE_NOT_ALLOWED'),JSON.stringify(g));
  }
  const {publicId,members:[withdrawn,locked,paid,other]}=await group([{status:'WITHDRAWN'},{locked:true},{},{}]);
  await assert.rejects(()=>service.issue(publicId,withdrawn.memberId,{},ACTOR),code('INVOICE_NOT_ALLOWED'));
  await assert.rejects(()=>service.issue(publicId,locked.memberId,{},ACTOR),code('INVOICE_NOT_ALLOWED'));
  await orders.attestPayment(publicId,paid.memberId,{attest:true,amountAgorot:25000,method:'CASH',receivedOn:new Date(clock).toISOString().slice(0,10)},ACTOR);
  await assert.rejects(()=>service.issue(publicId,paid.memberId,{},ACTOR),code('ORDER_ALREADY_PAID'));
  const foreign=await group();
  await assert.rejects(()=>service.issue(publicId,foreign.members[0].memberId,{},ACTOR),code('MEMBER_NOT_FOUND'));
  // A request never chooses the shipping amount (even the right one), and pay_by stays within 1 hour..14 days.
  for(const body of [{shippingAgorot:1500},{shippingAgorot:0},{shippingAgorot:-1},{payBy:'tomorrow'},
   {payBy:new Date(clock+30*60000).toISOString()},{payBy:new Date(clock+15*24*HOUR).toISOString()}])
   await assert.rejects(()=>service.issue(publicId,other.memberId,body,ACTOR),code('INVALID_INVOICE_REQUEST'),JSON.stringify(body));
  assert.equal(shopify.calls.length,0,'no refused request reaches Shopify');
 });

 await t.test('an explicit pay_by is kept; the stock hold is capped at it; one shipping amount per group',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[a,b]}=await group([{},{}],{shipping:2000});
  const payBy=new Date(clock+90*60000);
  const out=await service.issue(publicId,a.memberId,{payBy:payBy.toISOString()},ACTOR);
  const row=await invoice(out.invoiceId);
  assert.equal(new Date(row.pay_by).getTime(),payBy.getTime());
  assert.equal(new Date(row.reserve_until).getTime(),Math.min(payBy.getTime(),clock+2*HOUR));
  assert.equal(BigInt(row.shipping_agorot),2000n,'the stored group shipping amount');
  await assert.rejects(()=>service.setShipping(publicId,{shippingAgorot:1500},ACTOR),code('SHIPPING_LOCKED'));
  await assert.rejects(()=>db.query('UPDATE delivery_groups SET invoice_shipping_agorot=1500 WHERE public_id=$1',[publicId]),/already exist/,'031 refuses it too');
  assert.equal((await service.issue(publicId,b.memberId,{},ACTOR)).status,'OPEN');
  assert.equal(BigInt((await rows('SELECT shipping_agorot FROM member_draft_orders WHERE member_id=$1',[b.memberId]))[0].shipping_agorot),2000n);
 });

 await t.test('a draft that does not match the approved order goes to REVIEW and its link is never kept or shown',async()=>{
  const cases:[string,(s:FakeShopify)=>void][]=[
   ['PRICE_MISMATCH',s=>s.prices.set(V(11),13000n)],
   ['TAX_MISMATCH',s=>{s.taxesIncluded=false;}],
   ['SHIPPING_MISMATCH',s=>{s.shippingOverride={custom:false};}],
   ['SHIPPING_MISMATCH',s=>{s.shippingOverride={agorot:1600n};}],
   ['SHIPPING_MISMATCH',s=>{s.shippingOverride={title:'Standard'};}],
   ['LINES_MISMATCH',s=>{s.dropLine=true;}]];
  for(const [expected,arrange] of cases){
   const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group([{lines:[{variantId:V(11),quantity:2,unitAgorot:'12500'},{variantId:V(13),quantity:1,unitAgorot:'12500'}]}]);
   arrange(shopify);
   const out=await service.issue(publicId,m.memberId,{},ACTOR);
   assert.equal(out.status,'REVIEW');assert.equal(out.reviewCode,expected);
   const row=await invoice(out.invoiceId);
   assert.equal(row.invoice_url,null);assert.match(row.draft_order_id,/DraftOrder/);
   const mine=await service.memberInvoice(publicId,m.token) as any;
   assert.equal(mine.invoice.status,'REVIEW','never presented as unpaid or payable');assert.equal(mine.invoice.invoiceUrl,undefined);
   assert.equal((await service.groupInvoices(publicId)).invoices[0].hasOwnProperty('invoiceUrl'),false);
   await assert.rejects(()=>service.issue(publicId,m.memberId,{},ACTOR).then(r=>{if(r.invoiceId!==out.invoiceId)throw Error('second invoice');throw {code:'SAME'};}),code('SAME'),'a live REVIEW invoice blocks another one');
  }
 });

 await t.test('an ambiguous create is recovered by the exact reference, never sent twice',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  shopify.create.push('timeout-after');
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.equal(out.status,'OPEN');
  assert.equal(shopify.count('create'),1);assert.equal(shopify.count('find'),1);assert.equal(shopify.live().length,1);
  assert.equal((await invoice(out.invoiceId)).draft_order_id,shopify.live()[0].snap.id);
 });

 await t.test('an unconfirmed create stays CREATING, goes to REVIEW after the grace period, and is closed only by the owner',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  shopify.create.push('timeout-before');
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.equal(out.status,'CREATING');
  assert.equal((await service.issue(publicId,m.memberId,{},ACTOR)).status,'CREATING');
  assert.equal((await service.resolve(out.invoiceId)).status,'CREATING');
  assert.equal(shopify.count('create'),1,'never re-sent');
  await assert.rejects(()=>service.cancel(out.invoiceId,{confirm:true},ACTOR),code('INVOICE_PENDING'));
  clock+=16*60000;
  const review=await service.resolve(out.invoiceId);
  assert.equal(review.status,'REVIEW');assert.equal(review.reviewCode,'CREATE_UNCONFIRMED');
  await assert.rejects(()=>service.issue(publicId,m.memberId,{},ACTOR).then(r=>{throw {code:r.status};}),code('REVIEW'));
  await assert.rejects(()=>service.cancel(out.invoiceId,{},ACTOR),code('INVALID_INVOICE_REQUEST'));
  const closed=await service.cancel(out.invoiceId,{confirm:true},ACTOR);
  assert.equal(closed.status,'FAILED');assert.equal(closed.closeReason,'OWNER_CANCELLED');
  const next=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.notEqual(next.invoiceId,out.invoiceId);assert.equal(next.status,'OPEN');
  assert.notEqual((await invoice(next.invoiceId)).reference,(await invoice(out.invoiceId)).reference);
 });

 await t.test('a late draft found for an unconfirmed invoice is deleted when the owner cancels it',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  shopify.create.push('timeout-before');
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  clock+=16*60000;
  assert.equal((await service.resolve(out.invoiceId)).reviewCode,'CREATE_UNCONFIRMED');
  // Shopify did create it after all (it appears in search later).
  const row=await invoice(out.invoiceId);
  await shopify.createDraft({reference:row.reference,groupPublicId:publicId,areaName:'x',lines:[{variantId:V(11),quantity:2}],shipping:{title:SHIPPING_TITLE,agorot:1500n},reserveInventoryUntil:new Date(clock+HOUR)});
  const closed=await service.cancel(out.invoiceId,{confirm:true},ACTOR);
  assert.equal(closed.status,'DELETED');assert.equal(shopify.live().length,0);
 });

 await t.test('definitive Shopify failures end FAILED and allow a new invoice later',async()=>{
  for(const [mode,reason] of [['reject','DRAFT_REJECTED'],['not-executed','SHOPIFY_NOT_EXECUTED'],['scope','SHOPIFY_SCOPE_MISSING']]){
   const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
   shopify.create.push(mode);
   const out=await service.issue(publicId,m.memberId,{},ACTOR);
   assert.equal(out.status,'FAILED');assert.equal(out.closeReason,reason);
   assert.equal(shopify.count('find'),0);
   assert.equal((await service.issue(publicId,m.memberId,{},ACTOR)).status,'OPEN');
  }
 });

 await t.test('several drafts with one reference go to REVIEW (never picked automatically)',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  shopify.create.push('timeout-twice');
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.equal(out.status,'REVIEW');assert.equal(out.reviewCode,'MULTIPLE_DRAFTS');
 });

 await t.test('a verified payment: PAID, one SHOPIFY_CHECKOUT record, order locked; repeats and races change nothing',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  const row=await invoice(out.invoiceId);
  assert.equal((await service.resolve(out.invoiceId)).status,'OPEN','unpaid stays OPEN');
  const order=shopify.pay(row.draft_order_id);
  const results=await Promise.all([service.resolve(out.invoiceId),service.resolve(out.invoiceId),service.sweep(),service.resolve(out.invoiceId)]);
  assert.equal((results[0] as any).status,'PAID');
  const paid=await invoice(out.invoiceId);
  assert.equal(paid.status,'PAID');assert.equal(paid.shopify_order_id,order.id);assert.equal(paid.invoice_url,null);
  const recs=await records(m.memberId);
  assert.equal(recs.length,1);assert.equal(recs[0].method,'SHOPIFY_CHECKOUT');assert.equal(Number(recs[0].amount_agorot),26500);
  assert.equal(recs[0].reference,order.name);assert.equal(recs[0].cart_fingerprint,row.cart_fingerprint);assert.equal(recs[0].voided_at,null);
  assert.deepEqual(await member(m.memberId),{order_state:'LOCKED',locked_reason:'PAID_EXTERNAL'});
  assert.equal((await rows("SELECT count(*)::int AS n FROM admin_audit WHERE subject=$1 AND action='member.invoice_paid'",[m.memberId]))[0].n,1);
  await service.sweep();await service.resolve(out.invoiceId);
  assert.equal((await records(m.memberId)).length,1);
  const mine=await service.memberInvoice(publicId,m.token) as any;
  assert.equal(mine.invoice.status,'PAID');assert.equal(mine.invoice.invoiceUrl,undefined);
  await assert.rejects(()=>service.issue(publicId,m.memberId,{},ACTOR),code('ORDER_ALREADY_PAID'));
 });

 await t.test('payments that are not complete, cancelled, test, of another total or duplicate go to REVIEW, unrecorded',async()=>{
  const cases:[string,Partial<Order>][]=[['ORDER_NOT_PAID',{financialStatus:'PENDING'}],['ORDER_NOT_PAID',{outstandingAgorot:100n}],['ORDER_CANCELLED',{cancelledAt:new Date().toISOString()}],
   ['TEST_ORDER',{test:true}],['PAID_TOTAL_MISMATCH',{totalAgorot:26000n}]];
  for(const [expected,order] of cases){
   const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
   const out=await service.issue(publicId,m.memberId,{},ACTOR);
   const paid=shopify.pay((await invoice(out.invoiceId)).draft_order_id,order);
   const r=await service.resolve(out.invoiceId);
   assert.equal(r.status,'REVIEW',expected);assert.equal(r.reviewCode,expected);
   const row=await invoice(out.invoiceId);
   assert.equal(row.shopify_order_id,paid.id);assert.equal(row.invoice_url,null);
   assert.equal((await records(m.memberId)).length,0);assert.equal((await member(m.memberId)).order_state,'OPEN');
   await service.resolve(out.invoiceId);
   assert.equal((await rows("SELECT count(*)::int AS n FROM admin_audit WHERE subject=$1 AND action='member.invoice_review'",[m.memberId]))[0].n,1,'a repeated check writes nothing');
  }
  // A pending payment that completes later is recorded from REVIEW.
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  const draftId=(await invoice(out.invoiceId)).draft_order_id;
  const order=shopify.pay(draftId,{financialStatus:'PENDING'});
  assert.equal((await service.resolve(out.invoiceId)).reviewCode,'ORDER_NOT_PAID');
  (shopify.drafts.get(draftId)!.snap.order as any).financialStatus='PAID';
  assert.equal((await service.resolve(out.invoiceId)).status,'PAID');
  assert.equal((await invoice(out.invoiceId)).shopify_order_id,order.id);assert.equal((await records(m.memberId)).length,1);
  // Test orders count only where allowed (development stores).
  const dev=make(new FakeShopify(),draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'true',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:'test-client-secret-00000000',DRAFT_INVOICE_ACCEPT_TEST_ORDERS:'true',DRAFT_INVOICE_PAYMENT_GATEWAYS:'test-checkout'},false));
  const devShop=(dev as any).gateway as FakeShopify,g2=await group();
  const o2=await dev.issue(g2.publicId,g2.members[0].memberId,{},ACTOR);
  devShop.pay((await invoice(o2.invoiceId)).draft_order_id,{test:true});
  assert.equal((await dev.resolve(o2.invoiceId)).status,'PAID');
 });

 await t.test('no double payment: a manual payment is refused while an invoice is live; a Shopify payment after one goes to REVIEW',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  const day=new Date(clock).toISOString().slice(0,10);
  await assert.rejects(()=>orders.attestPayment(publicId,m.memberId,{attest:true,amountAgorot:25000,method:'BIT',receivedOn:day},ACTOR),code('INVOICE_OPEN'));
  // A record that exists anyway (written outside this flow) is never duplicated by the Shopify payment.
  await db.query(`INSERT INTO member_payment_records(id,member_id,group_id,amount_agorot,method,received_on,cart_fingerprint,attested_by) SELECT $1,id,group_id,25000,'BIT',$2,md5(cart_snapshot::text),$3 FROM group_members WHERE id=$4`,
   [randomUUID(),day,ACTOR,m.memberId]);
  shopify.pay((await invoice(out.invoiceId)).draft_order_id);
  const r=await service.resolve(out.invoiceId);
  assert.equal(r.status,'REVIEW');assert.equal(r.reviewCode,'DUPLICATE_PAYMENT');
  assert.equal((await records(m.memberId)).length,1);
 });

 await t.test('a paid order never gets a second invoice, even without the partial unique index and after the record is voided',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  shopify.pay((await invoice(out.invoiceId)).draft_order_id);
  assert.equal((await service.resolve(out.invoiceId)).status,'PAID');
  const definition=(await rows("SELECT indexdef FROM pg_indexes WHERE indexname='member_draft_orders_one_live'"))[0].indexdef;
  await db.query('DROP INDEX member_draft_orders_one_live');
  try{
   await assert.rejects(()=>service.issue(publicId,m.memberId,{},ACTOR),code('ORDER_ALREADY_PAID'));
   await orders.correctPayment(publicId,m.memberId,{attest:true,reason:'בדיקת ביטול'},ACTOR);
   await orders.releaseOrder(publicId,m.memberId,{attest:true,reason:'בדיקת שחרור'},ACTOR);
   assert.equal((await member(m.memberId)).order_state,'OPEN');
   await assert.rejects(()=>service.issue(publicId,m.memberId,{},ACTOR),code('ORDER_ALREADY_PAID'));
   await assert.rejects(()=>service.issueGroup(publicId,{},ACTOR).then(r=>{throw {code:(r.results[0] as any).error};}),code('ORDER_ALREADY_PAID'));
   assert.equal(shopify.count('create'),1);
  }finally{await db.query(definition);}
 });

 await t.test('pay_by: the reservation expiring changes nothing; after pay_by the draft is deleted; pay_by is never moved',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  const before=await invoice(out.invoiceId);
  clock+=3*HOUR; // past reserve_until (2 h), well before pay_by (48 h)
  assert.equal((await service.resolve(out.invoiceId)).status,'OPEN');
  assert.equal((await service.memberInvoice(publicId,m.token) as any).invoice.invoiceUrl,before.invoice_url,'the link stays payable after the stock hold');
  assert.equal(shopify.count('delete'),0);
  clock=new Date(before.pay_by).getTime()+1000;
  assert.equal((await service.memberInvoice(publicId,m.token) as any).invoice.invoiceUrl,undefined,'no link after pay_by, even before the sweep');
  const swept=await service.sweep();
  assert.ok(swept.checked>=1);
  const after=await invoice(out.invoiceId);
  assert.equal(after.status,'DELETED');assert.equal(after.close_reason,'PAY_BY_PASSED');assert.equal(after.invoice_url,null);
  assert.equal(new Date(after.pay_by).getTime(),new Date(before.pay_by).getTime());assert.equal(new Date(after.reserve_until).getTime(),new Date(before.reserve_until).getTime());
  assert.equal(shopify.live().length,0);
  assert.equal((await service.memberInvoice(publicId,m.token) as any).invoice.status,'EXPIRED');
  assert.equal((await service.issue(publicId,m.memberId,{},ACTOR)).status,'OPEN','a new invoice only by an explicit owner request');
 });

 await t.test('races with deletion: a refused delete stays DELETING and a payment that completes is recorded; an ambiguous delete is finished later',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[a,b]}=await group([{},{}]);
  const one=await service.issue(publicId,a.memberId,{},ACTOR);
  const two=await service.issue(publicId,b.memberId,{},ACTOR);
  clock+=49*HOUR;
  shopify.remove.push('refuse');
  assert.equal((await service.resolve(one.invoiceId)).status,'DELETING');
  assert.equal(shopify.live().length,2);
  shopify.pay((await invoice(one.invoiceId)).draft_order_id); // the customer was in checkout and finished paying
  const paid=await service.resolve(one.invoiceId);
  assert.equal(paid.status,'PAID');assert.equal((await records(a.memberId)).length,1);
  assert.equal((await rows("SELECT detail FROM admin_audit WHERE subject=$1 AND action='member.invoice_paid'",[a.memberId]))[0].detail,'PAID_WHILE_DELETING');
  shopify.remove.push('timeout-after');
  assert.equal((await service.resolve(two.invoiceId)).status,'DELETED','a fresh read shows the draft gone');
  // Ambiguous before Shopify acted: stays DELETING, the next sweep deletes it.
  const g=await group();
  const three=await service.issue(g.publicId,g.members[0].memberId,{},ACTOR);
  clock+=49*HOUR;
  shopify.remove.push('timeout-before');
  assert.equal((await service.resolve(three.invoiceId)).status,'DELETING');
  shopify.read.push('down');
  assert.equal((await service.resolve(three.invoiceId)).status,'DELETING','an unreadable draft changes nothing');
  assert.equal((await service.resolve(three.invoiceId)).status,'DELETED');
 });

 await t.test('owner cancel deletes an open invoice; a payment that already happened is recorded instead',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[a,b]}=await group([{},{}]);
  const one=await service.issue(publicId,a.memberId,{},ACTOR);
  const cancelled=await service.cancel(one.invoiceId,{confirm:true},ACTOR);
  assert.equal(cancelled.status,'DELETED');assert.equal(cancelled.closeReason,'CANCELLED');
  assert.equal((await rows("SELECT detail FROM admin_audit WHERE subject=$1 AND action='member.invoice_delete'",[a.memberId]))[0].detail,'OWNER_CANCELLED');
  const two=await service.issue(publicId,b.memberId,{},ACTOR);
  shopify.pay((await invoice(two.invoiceId)).draft_order_id);
  assert.equal((await service.cancel(two.invoiceId,{confirm:true},ACTOR)).status,'PAID');
  assert.equal((await service.cancel(two.invoiceId,{confirm:true},ACTOR)).status,'PAID');
  await assert.rejects(()=>service.cancel(randomUUID(),{confirm:true},ACTOR),code('INVOICE_NOT_FOUND'));
 });

 await t.test('a draft deleted in Shopify by someone else goes to REVIEW; one paid through a tagged order is recorded',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[a,b]}=await group([{},{}]);
  const one=await service.issue(publicId,a.memberId,{},ACTOR);
  shopify.drafts.get((await invoice(one.invoiceId)).draft_order_id)!.deleted=true;
  const r=await service.resolve(one.invoiceId);
  assert.equal(r.status,'REVIEW');assert.equal(r.reviewCode,'DRAFT_MISSING');assert.equal((await invoice(one.invoiceId)).invoice_url,null);
  const two=await service.issue(publicId,b.memberId,{},ACTOR);
  const id=(await invoice(two.invoiceId)).draft_order_id;
  shopify.pay(id);shopify.drafts.get(id)!.deleted=true;
  assert.equal((await service.resolve(two.invoiceId)).status,'PAID');assert.equal((await records(b.memberId)).length,1);
 });

 await t.test('payment source: only a verified checkout through an accepted gateway is recorded; everything else waits for the owner',async()=>{
  const TOTAL=26500n; // 2 x 125.00 + 15.00 shipping
  const cases:[string,string|null,(total:bigint)=>Partial<Order>][]=[
   ['genuine checkout SALE through the accepted gateway',null,t=>({transactions:[tx({agorot:t})]})],
   ['authorization then capture',null,t=>({transactions:[tx({kind:'AUTHORIZATION',agorot:t}),tx({kind:'CAPTURE',agorot:t})]})],
   ['split across two successful captures',null,t=>({transactions:[tx({kind:'CAPTURE',agorot:t-500n}),tx({kind:'CAPTURE',agorot:500n})]})],
   ['a failed attempt before the successful one',null,t=>({transactions:[tx({status:'FAILURE',agorot:t}),tx({agorot:t})]})],
   ['marked as paid by staff (manual gateway)','MANUAL_PAYMENT',t=>({transactions:[tx({gateway:'manual',manual:true,agorot:t})]})],
   ['manual gateway even with a listed name','MANUAL_PAYMENT',t=>({transactions:[tx({manual:true,agorot:t})]})],
   ['a failed manual attempt plus a real payment','MANUAL_PAYMENT',t=>({transactions:[tx({manual:true,status:'FAILURE',agorot:t}),tx({agorot:t})]})],
   ['unknown gateway','PAYMENT_GATEWAY_UNVERIFIED',t=>({transactions:[tx({gateway:'some-other-app',agorot:t})]})],
   ['gateway name differs only by case','PAYMENT_GATEWAY_UNVERIFIED',t=>({transactions:[tx({gateway:TEST_GATEWAY.toUpperCase(),agorot:t})]})],
   ['no gateway reported','PAYMENT_GATEWAY_UNVERIFIED',t=>({transactions:[tx({gateway:null,agorot:t})]})],
   ['duplicate charge (two successful sales)','DUPLICATE_TRANSACTION',t=>({transactions:[tx({agorot:t}),tx({agorot:t})]})],
   ['the same transaction listed twice','PAYMENT_UNVERIFIED',t=>{const one=tx({agorot:t});return {transactions:[one,{...one}]};}],
   ['transaction data missing','PAYMENT_UNVERIFIED',()=>({transactions:null})],
   ['no transactions at all','PAYMENT_UNVERIFIED',()=>({transactions:[]})],
   ['more transactions than read','PAYMENT_UNVERIFIED',t=>({transactions:[tx({agorot:t})],transactionsTruncated:true})],
   ['only pending or authorized money','PAYMENT_UNVERIFIED',t=>({transactions:[tx({status:'PENDING',agorot:t}),tx({kind:'AUTHORIZATION',agorot:t})]})],
   ['less than the total received','PAYMENT_UNVERIFIED',t=>({transactions:[tx({agorot:t-100n})]})],
   ['another currency','PAYMENT_UNVERIFIED',t=>({transactions:[tx({agorot:t,currency:'USD'})]})],
   ['an unknown transaction kind','PAYMENT_UNVERIFIED',t=>({transactions:[tx({agorot:t}),tx({kind:'NEW_KIND',agorot:0n})]})],
   ['an unknown status','PAYMENT_UNVERIFIED',t=>({transactions:[tx({agorot:t,status:'SETTLING'})]})],
   ['refunded afterwards','PAYMENT_ADJUSTED',t=>({transactions:[tx({agorot:t}),tx({kind:'REFUND',agorot:1000n})]})],
   ['a test transaction in production','TEST_ORDER',t=>({transactions:[tx({agorot:t,test:true})]})],
  ];
  for(const [name,expected,make_] of cases){
   const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group();
   const out=await service.issue(publicId,m.memberId,{},ACTOR);
   const draftId=(await invoice(out.invoiceId)).draft_order_id;
   assert.equal(shopify.drafts.get(draftId)!.snap.totalAgorot,TOTAL);
   shopify.pay(draftId,make_(TOTAL));
   const r=await service.resolve(out.invoiceId);
   if(expected===null){
    assert.equal(r.status,'PAID',name);assert.equal((await records(m.memberId)).length,1,name);
    assert.equal(BigInt((await records(m.memberId))[0].amount_agorot),TOTAL,name);
   }else{
    assert.equal(r.status,'REVIEW',name);assert.equal(r.reviewCode,expected,name);
    assert.equal((await records(m.memberId)).length,0,name+': nothing recorded');assert.equal((await member(m.memberId)).order_state,'OPEN',name);
    assert.equal((await service.memberInvoice(publicId,m.token) as any).invoice.status,'REVIEW',name);
   }
  }
  // An empty accepted-gateway list (the default) records nothing automatically, even for a clean checkout.
  const strict=make(new FakeShopify(),draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'true',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:'test-client-secret-00000000'},false));
  const strictShop=(strict as any).gateway as FakeShopify,g=await group();
  const o=await strict.issue(g.publicId,g.members[0].memberId,{},ACTOR);
  strictShop.pay((await invoice(o.invoiceId)).draft_order_id);
  assert.equal((await strict.resolve(o.invoiceId)).reviewCode,'PAYMENT_GATEWAY_UNVERIFIED');
  // A payment found through the order search (draft already gone) is held to the same rule.
  const shopify=new FakeShopify(),service=make(shopify),h=await group();
  const out=await service.issue(h.publicId,h.members[0].memberId,{},ACTOR);
  const draftId=(await invoice(out.invoiceId)).draft_order_id;
  shopify.pay(draftId,{transactions:[tx({manual:true,gateway:'manual',agorot:TOTAL})]});
  shopify.drafts.get(draftId)!.deleted=true;
  assert.equal((await service.resolve(out.invoiceId)).reviewCode,'MANUAL_PAYMENT');
 });

 await t.test('switched off after issuing: no new invoice or customer link, but existing ones are still reconciled and closed',async()=>{
  const shopify=new FakeShopify(),{publicId,members:[m,n2]}=await group([{},{}]);
  const out=await make(shopify).issue(publicId,m.memberId,{},ACTOR);
  const off=make(shopify,draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'false',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:'test-client-secret-00000000'},false));
  assert.ok(off.enabled===false);
  await assert.rejects(()=>off.issue(publicId,n2.memberId,{},ACTOR),code('INVOICES_DISABLED'));
  assert.deepEqual(await off.memberInvoice(publicId,m.token),{invoice:null});
  clock=new Date((await invoice(out.invoiceId)).pay_by).getTime()+1000;
  await off.sweep();
  assert.equal((await invoice(out.invoiceId)).status,'DELETED');
 });

 await t.test('after every invoice ended (DELETED) the shipping amount may change and new invoices use it',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[m]}=await group([{}]);
  const out=await service.issue(publicId,m.memberId,{},ACTOR);
  await service.cancel(out.invoiceId,{confirm:true},ACTOR);
  assert.equal((await invoice(out.invoiceId)).status,'DELETED');
  assert.deepEqual(await service.setShipping(publicId,{shippingAgorot:2500},ACTOR),{shippingAgorot:2500,changed:true});
  const next=await service.issue(publicId,m.memberId,{},ACTOR);
  assert.equal(next.status,'OPEN');assert.equal(BigInt((await invoice(next.invoiceId)).shipping_agorot),2500n);
 });

 await t.test('issueGroup issues for every eligible order and reports the others',async()=>{
  const shopify=new FakeShopify(),service=make(shopify),{publicId,members:[a,b,c]}=await group([{},{locked:true},{},{status:'WITHDRAWN'}]);
  const out=await service.issueGroup(publicId,{},ACTOR);
  assert.equal(out.results.length,3,'withdrawn orders are not considered');
  // Orders inserted in the same clock tick have no defined order: compare by order id.
  const by=Object.fromEntries(out.results.map((r:any)=>[r.memberId,r.status??r.error]));
  assert.deepEqual(by,{[a.memberId]:'OPEN',[b.memberId]:'INVOICE_NOT_ALLOWED',[c.memberId]:'OPEN'});
  await assert.rejects(()=>service.issueGroup(publicId,{shippingAgorot:900},ACTOR),code('INVALID_INVOICE_REQUEST'));
  assert.equal(shopify.count('create'),2);
 });

 await t.test('nothing logged or audited carries a link, contact details or cart contents',async()=>{
  const audit=JSON.stringify(await rows("SELECT * FROM admin_audit WHERE action LIKE 'member.invoice_%'"));
  for(const text of [...logs,audit])for(const secret of ['https://','invoices/','@example.test','+97250','variantId','ProductVariant'])assert.ok(!text.includes(secret),'leaked '+secret);
  assert.ok(logs.length>20);
 });
});
