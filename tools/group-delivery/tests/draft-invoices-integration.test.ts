// Shopify invoices wired into the app (Step 4): owner routes and the group page section, the customer's invoice read,
// the Shopify webhook (HMAC, shop, replay; never a payment from its body), reconciliation, payment corrections with the
// invoice total, and concurrent requests. The real Express app on PGlite with a fake Draft Orders gateway; no request
// ever leaves the process. Contact details are synthetic.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {adminFixture,AREA} from './admin-fixture.js';
import {draftInvoicesConfig,type DraftInvoices} from '../src/draft-invoices.js';
import {draftReferenceTag} from '../src/shopify-draft-orders.js';
import {FakeShopify,HOUR} from './fake-draft-orders.js';

const SECRET='test-client-secret-00000000';
const ENABLED=draftInvoicesConfig({DRAFT_INVOICES_ENABLED:'true',SHOPIFY_CLIENT_ID:'test-client-id',SHOPIFY_CLIENT_SECRET:SECRET,DRAFT_INVOICE_PAYMENT_GATEWAYS:'test-checkout'},false);
const LINES=[{variantId:'1',quantity:4},{variantId:'2',quantity:1}]; // 5 x 125.00 = 625.00 at the fixture's prices
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));

test('Shopify invoices are off by default: no section, no link, no webhook',{timeout:120000},async()=>{
 const f=await adminFixture();
 try{
  const {cookie}=await f.login();
  const joined=await f.groups.joinArea({...f.person(),areaPublicId:AREA.ashkelon,lines:LINES});
  await f.groups.approve(joined.group.publicId);
  const page=await(await fetch(f.cfg.origin+'/admin/groups/'+joined.group.publicId,{headers:{Cookie:cookie}})).text();
  assert.ok(!page.includes('חשבוניות תשלום ב־Shopify'));
  const read=await fetch(f.cfg.origin+'/api/v1/groups/'+joined.group.publicId+'/member/invoice',{method:'POST',headers:{Origin:f.cfg.origin,'Content-Type':'application/json',Authorization:'Bearer '+joined.memberToken},body:'{}'});
  assert.deepEqual(await read.json(),{invoice:null});
  const hook=await fetch(f.cfg.origin+'/webhooks/shopify/invoices',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(hook.status,404);
 }finally{await f.close();}
});

test('Shopify invoices through the app',{timeout:400000},async t=>{
 let clock=Date.now();
 const shopify=new FakeShopify(),logs:string[]=[];
 const f=await adminFixture({draftInvoices:{config:ENABLED,gateway:shopify,now:()=>new Date(clock),log:l=>logs.push(l)}});
 const invoices=f.app.locals.invoices as DraftInvoices;
 try{
  const {cookie,csrf}=await f.login();
  const origin=f.cfg.origin;
  const one=async(sql:string,v:any[]=[])=>(await f.db.query(sql,v)).rows[0];
  const all=async(sql:string,v:any[]=[])=>(await f.db.query(sql,v)).rows as any[];
  const page=async(id:string)=>(await fetch(origin+'/admin/groups/'+id,{headers:{Cookie:cookie}})).text();
  const form=async(path:string,fields:Record<string,string>,opts:{auth?:boolean;csrf?:string;origin?:string}={})=>{
   const r=await fetch(origin+path,{method:'POST',redirect:'manual',headers:{...(opts.auth===false?{}:{Cookie:cookie}),Origin:opts.origin??origin,'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({csrf:opts.csrf??csrf,...fields})});
   return {status:r.status,location:decodeURIComponent(r.headers.get('location')||'')};
  };
  const api=async(path:string,body:any)=>{const r=await fetch(origin+path,{method:'POST',headers:{Cookie:cookie,Origin:origin,'X-CSRF-Token':csrf,'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:r.status,body:await r.json() as any};};
  const customer=async(id:string,token:string)=>{
   const r=await fetch(origin+'/api/v1/groups/'+id+'/member/invoice',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Authorization:'Bearer '+token},body:'{}'});
   return {status:r.status,body:await r.json() as any};
  };
  // An approved group (no cards) with n orders; shipping optionally set through the owner form.
  const approved=async(area:string,n=2,shipping?:string)=>{
   const first=await f.groups.joinArea({...f.person(),areaPublicId:area,lines:LINES});
   const id=first.group.publicId,tokens=[first.memberToken];
   for(let i=1;i<n;i++)tokens.push((await f.groups.join(id,{...f.person(),areaPublicId:area,lines:[{variantId:'3',quantity:2}]})).memberToken);
   await f.groups.approve(id);
   const members=(await all('SELECT m.id FROM group_members m JOIN delivery_groups g ON g.id=m.group_id WHERE g.public_id=$1 ORDER BY m.created_at,m.id',[id])).map(r=>r.id as string);
   if(shipping!==undefined)assert.match((await form('/admin/groups/'+id+'/invoices/shipping',{shipping,confirm:'yes'})).location,/invoiceNotice=shipping_set/);
   return {id,tokens,members};
  };
  const latest=async(memberId:string)=>one('SELECT * FROM member_draft_orders WHERE member_id=$1 ORDER BY created_at DESC LIMIT 1',[memberId]);
  const hook=(body:any,headers:Record<string,string>={},secret=SECRET)=>{
   const raw=JSON.stringify(body);
   return fetch(origin+'/webhooks/shopify/invoices',{method:'POST',headers:{'Content-Type':'application/json','X-Shopify-Hmac-Sha256':createHmac('sha256',secret).update(raw).digest('base64'),
    'X-Shopify-Shop-Domain':'example.myshopify.com','X-Shopify-Topic':'orders/paid','X-Shopify-Webhook-Id':'wh-'+Math.random().toString(16).slice(2),...headers},body:raw});
  };
  const until=async(check:()=>Promise<boolean>,ms=4000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await sleep(25);}throw Error('timeout');};

  await t.test('owner only: every invoice action needs the session, the CSRF token and the exact Origin',async()=>{
   const g=await approved(AREA.ashdod,1);
   const paths:[string,Record<string,string>][]=[['/admin/groups/'+g.id+'/invoices/shipping',{shipping:'15.00',confirm:'yes'}],['/admin/groups/'+g.id+'/invoices/issue',{payHours:'48',confirm:'yes'}],
    ['/admin/groups/'+g.id+'/invoices/members/'+g.members[0],{payHours:'48'}]];
   for(const [path,fields] of paths){
    assert.ok([303,401,403].includes((await form(path,fields,{auth:false})).status),path);
    assert.equal((await form(path,fields,{csrf:'wrong'})).status,403,path);
    assert.equal((await form(path,fields,{origin:'https://evil.example'})).status,403,path);
   }
   assert.equal((await fetch(origin+'/admin/api/groups/'+g.id+'/invoices')).status,401);
   assert.equal(shopify.count('create'),0);
   assert.equal((await one('SELECT invoice_shipping_agorot FROM delivery_groups WHERE public_id=$1',[g.id])).invoice_shipping_agorot,null);
  });

  await t.test('shipping is the group\'s stored amount: required first, never from the request, frozen once invoices exist',async()=>{
   const g=await approved(AREA.beerSheva,2);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/issue',{payHours:'48',confirm:'yes'})).location,/invoiceError=SHIPPING_NOT_SET/);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/shipping',{shipping:'15.00'})).location,/invoiceError=INVALID_INVOICE_REQUEST/,'confirmation required');
   assert.match((await form('/admin/groups/'+g.id+'/invoices/shipping',{shipping:'abc',confirm:'yes'})).location,/invoiceError=INVALID_INVOICE_REQUEST/);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/shipping',{shipping:'1000.01',confirm:'yes'})).location,/invoiceError=INVALID_INVOICE_REQUEST/);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/shipping',{shipping:'15.00',confirm:'yes'})).location,/invoiceNotice=shipping_set/);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/shipping',{shipping:'15',confirm:'yes'})).location,/invoiceNotice=shipping_unchanged/);
   const refused=await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{shippingAgorot:1});
   assert.equal(refused.status,400);assert.equal(refused.body.code,'INVALID_INVOICE_REQUEST');
   assert.equal(shopify.count('create'),0);
   const issued=await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{});
   assert.equal(issued.status,200);assert.equal(issued.body.status,'OPEN');
   const row=await latest(g.members[0]);
   assert.equal(Number(row.shipping_agorot),1500);assert.equal(Number(row.amount_agorot),62500+1500);
   assert.equal(shopify.calls.filter(c=>c.op==='create').at(-1)!.input.shipping.agorot,1500n);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/shipping',{shipping:'20.00',confirm:'yes'})).location,/invoiceError=SHIPPING_LOCKED/);
   assert.equal(Number((await one('SELECT invoice_shipping_agorot FROM delivery_groups WHERE public_id=$1',[g.id])).invoice_shipping_agorot),1500);
   const audit=await all("SELECT action,result,detail,amount_agorot FROM admin_audit WHERE target=$1 AND action='group.invoice_shipping' ORDER BY at,id",[g.id]);
   assert.deepEqual(audit.map(a=>a.result),['DENIED','DENIED','DENIED','OK','DENIED']);
  });

  await t.test('issuing: the 48-hour default, no duplicates on double submit or concurrent requests, one Shopify draft per order',async()=>{
   const g=await approved(AREA.sderot,3,'12.50');
   const before=shopify.count('create');
   const results=await Promise.all([...Array(6)].map(()=>api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{})));
   assert.ok(results.every(r=>r.status===200),JSON.stringify(results.map(r=>r.body)));
   assert.equal(new Set(results.map(r=>r.body.invoiceId)).size,1,'one invoice');
   assert.equal(shopify.count('create')-before,1,'one Shopify draft');
   const both=await Promise.all([form('/admin/groups/'+g.id+'/invoices/issue',{payHours:'48',confirm:'yes'}),form('/admin/groups/'+g.id+'/invoices/issue',{payHours:'48',confirm:'yes'})]);
   for(const r of both)assert.match(r.location,/invoiceNotice=issued/);
   assert.equal(shopify.count('create')-before,3,'one per order, whatever the concurrency');
   assert.equal(Number((await one("SELECT count(*) AS n FROM member_draft_orders d JOIN delivery_groups g ON g.id=d.group_id WHERE g.public_id=$1",[g.id])).n),3);
   const row=await latest(g.members[1]);
   assert.equal(new Date(row.pay_by).getTime()-new Date(row.created_at).getTime(),48*HOUR);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/issue',{payHours:'0',confirm:'yes'})).location,/invoiceError=INVALID_INVOICE_REQUEST/);
  });

  await t.test('owner page: status, deadline and a copy button only for a payable link; customer sees it only with the receipt',async()=>{
   const g=await approved(AREA.ashkelon,2,'15.00');
   assert.match((await form('/admin/groups/'+g.id+'/invoices/members/'+g.members[0],{payHours:'24'})).location,/invoiceNotice=issued/);
   const row=await latest(g.members[0]);
   assert.equal(new Date(row.pay_by).getTime()-new Date(row.created_at).getTime(),24*HOUR,'explicit owner deadline');
   const html=await page(g.id);
   for(const text of ['חשבוניות תשלום ב־Shopify','פתוחה לתשלום','לתשלום עד','העתקת קישור התשלום','בדיקת מצב מול Shopify','ביטול החשבונית'])assert.ok(html.includes(text),text);
   assert.ok(html.includes('data-copy="'+row.invoice_url+'"'));
   assert.ok(!/<script(?![^>]*src=)/.test(html),'no inline script');
   // Customer: only with the order's own receipt, only the link while payable, never ids, codes or contact details.
   const mine=await customer(g.id,g.tokens[0]);
   assert.equal(mine.status,200);
   assert.deepEqual(Object.keys(mine.body.invoice).sort(),['amountAgorot','invoiceUrl','payBy','shippingAgorot','status']);
   assert.equal(mine.body.invoice.status,'OPEN');assert.equal(mine.body.invoice.invoiceUrl,row.invoice_url);assert.equal(mine.body.invoice.amountAgorot,64000);
   assert.deepEqual((await customer(g.id,g.tokens[1])).body,{invoice:null},'another order sees only its own (none)');
   assert.equal((await customer(g.id,'0'.repeat(64))).status,401);
   assert.equal((await customer(g.id,'')).status,401);
   const text=JSON.stringify(mine.body);
   for(const secret of ['@example.test','DraftOrder','gd-draft',row.id,row.reference])assert.ok(!text.includes(secret),secret);
   // Past pay_by: no link anywhere, even before any sweep; the customer reads "expired".
   clock=new Date(row.pay_by).getTime()+1000;
   const expired=await customer(g.id,g.tokens[0]);
   assert.equal(expired.body.invoice.status,'EXPIRED');assert.equal(expired.body.invoice.invoiceUrl,undefined);
   assert.ok(!(await page(g.id)).includes('data-copy="'+row.invoice_url+'"'));
   await invoices.sweep();
   assert.equal((await latest(g.members[0])).status,'DELETED');assert.equal((await latest(g.members[0])).close_reason,'PAY_BY_PASSED');
   assert.equal((await customer(g.id,g.tokens[0])).body.invoice.status,'EXPIRED');
   clock=Date.now();
  });

  await t.test('REVIEW: identified for the owner, never a link, never shown to the customer as unpaid',async()=>{
   const g=await approved(AREA.ashdod,1,'15.00');
   shopify.prices.set('gid://shopify/ProductVariant/1',13000n);
   const out=await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{});
   shopify.prices.clear();
   assert.equal(out.body.status,'REVIEW');assert.equal(out.body.reviewCode,'PRICE_MISMATCH');
   const html=await page(g.id);
   assert.ok(html.includes('דורשת בדיקה'));assert.ok(html.includes('מחירי המוצרים ב־Shopify כעת שונים'));
   assert.ok(!html.includes('העתקת קישור התשלום'));assert.ok(!html.includes('https://shop.example.test/invoices/'));
   const mine=(await customer(g.id,g.tokens[0])).body.invoice;
   assert.equal(mine.status,'REVIEW');assert.equal(mine.invoiceUrl,undefined);
   // Manual payment recording is refused while the invoice is under review (the customer may already have paid).
   assert.match((await form('/admin/groups/'+g.id+'/members/'+g.members[0]+'/external-payment',{amount:'625.00',method:'CASH',receivedOn:'2026-12-01',attest:'yes'})).location,/orderError=INVOICE_OPEN/);
   // Cancel needs the explicit confirmation; then the draft is deleted and the customer reads "cancelled".
   const row=await latest(g.members[0]);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/'+row.id+'/cancel',{})).location,/invoiceError=INVALID_INVOICE_REQUEST/);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/'+row.id+'/cancel',{confirm:'yes'})).location,/invoiceNotice=cancelled/);
   assert.equal((await latest(g.members[0])).status,'DELETED');
   assert.equal(shopify.live().filter(d=>d.snap.id===row.draft_order_id).length,0);
   assert.equal((await customer(g.id,g.tokens[0])).body.invoice.status,'CANCELLED');
   // Reissue (a new deadline is only ever a new invoice).
   assert.equal((await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{payBy:new Date(clock+72*HOUR).toISOString()})).body.status,'OPEN');
  });

  await t.test('REVIEW with a real payment stays REVIEW on cancel: never assumed unpaid',async()=>{
   const g=await approved(AREA.beerSheva,1,'15.00');
   const out=await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{});
   const row=await latest(g.members[0]);
   shopify.pay(row.draft_order_id,{totalAgorot:1000n});
   const checked=await api('/admin/api/groups/'+g.id+'/invoices/'+out.body.invoiceId+'/check',{});
   assert.equal(checked.body.status,'REVIEW');assert.equal(checked.body.reviewCode,'PAID_TOTAL_MISMATCH');
   const deletes=shopify.count('delete');
   const cancelled=await api('/admin/api/groups/'+g.id+'/invoices/'+out.body.invoiceId+'/cancel',{confirm:true});
   assert.equal(cancelled.status,409);assert.equal(cancelled.body.code,'INVOICE_HAS_PAYMENT','a paid draft is never deleted or treated as unpaid');
   assert.equal((await latest(g.members[0])).status,'REVIEW');assert.equal(shopify.count('delete'),deletes);
   assert.match((await form('/admin/groups/'+g.id+'/invoices/'+out.body.invoiceId+'/cancel',{confirm:'yes'})).location,/invoiceError=INVOICE_HAS_PAYMENT/);
   await invoices.sweep();assert.equal((await latest(g.members[0])).status,'REVIEW','the sweep never closes it either');
   assert.ok((await page(g.id)).includes('ייתכן שהתשלום התקבל'));
   assert.equal((await customer(g.id,g.tokens[0])).body.invoice.status,'REVIEW');
   assert.equal((await all('SELECT 1 FROM member_payment_records WHERE member_id=$1',[g.members[0]])).length,0);
  });

  await t.test('webhooks: HMAC and shop verified, replays ignored, and a payment only from a fresh Shopify read',async()=>{
   const g=await approved(AREA.sderot,1,'15.00');
   const out=await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{});
   const row=await latest(g.members[0]),tags='group-delivery, '+draftReferenceTag(row.reference);
   const reads=()=>shopify.count('read');
   let before=reads();
   assert.equal((await hook({tags},{},'wrong-secret-0000000000')).status,401);
   assert.equal((await hook({tags},{'X-Shopify-Shop-Domain':'other.myshopify.com'})).status,401);
   assert.equal((await hook({tags},{'X-Shopify-Hmac-Sha256':''})).status,401);
   assert.equal(reads(),before,'nothing checked for an unverified request');
   // A verified webhook that claims payment, while Shopify says the draft is unpaid: nothing is recorded.
   const forged={tags,financial_status:'paid',total_price:'640.00',id:1,admin_graphql_api_id:'gid://shopify/Order/1'};
   assert.equal((await hook(forged,{'X-Shopify-Webhook-Id':'wh-forged-'+row.reference})).status,200);
   await until(async()=>reads()>before);await sleep(50);
   // A replay of the same delivery while the invoice is live: answered, remembered once, no second check.
   const replayed=reads();
   assert.deepEqual(await(await hook(forged,{'X-Shopify-Webhook-Id':'wh-forged-'+row.reference})).json(),{ok:true,duplicate:true});
   await sleep(100);assert.equal(reads(),replayed,'a replay does no work');
   assert.equal((await latest(g.members[0])).status,'OPEN');
   assert.equal((await all('SELECT 1 FROM member_payment_records WHERE member_id=$1',[g.members[0]])).length,0);
   // Unrelated topics and references do nothing.
   before=reads();
   assert.equal((await hook({tags},{'X-Shopify-Topic':'products/update'})).status,200);
   assert.equal((await hook({tags:'gd-draft-'+'0'.repeat(24)},{'X-Shopify-Webhook-Id':'wh-unrelated-1'})).status,200);
   await sleep(100);assert.equal(reads(),before);
   assert.equal(Number((await one("SELECT count(*) AS n FROM shopify_webhook_receipts WHERE webhook_id='wh-unrelated-1'")).n),0,'unrelated deliveries are not stored');
   // The customer pays; the webhook triggers the check; the payment is recorded once, from Shopify's own data.
   shopify.pay(row.draft_order_id);
   const id='wh-paid-'+row.reference;
   assert.equal((await hook({tags},{'X-Shopify-Webhook-Id':id})).status,200);
   await until(async()=>(await latest(g.members[0])).status==='PAID');
   before=reads();
   const replay=await hook({tags},{'X-Shopify-Webhook-Id':id});
   assert.equal((await replay.json()).ok,true);
   await sleep(100);assert.equal(reads(),before,'a replay after payment does no work (nothing live to check)');
   const draftHook=await hook({id:Number(row.draft_order_id.split('/').pop()),admin_graphql_api_id:row.draft_order_id},{'X-Shopify-Topic':'draft_orders/update'});
   assert.equal(draftHook.status,200);await sleep(100);
   const records=await all('SELECT method,amount_agorot,attested_by FROM member_payment_records WHERE member_id=$1',[g.members[0]]);
   assert.equal(records.length,1);assert.equal(records[0].method,'SHOPIFY_CHECKOUT');assert.equal(Number(records[0].amount_agorot),64000);
   assert.equal((await one('SELECT order_state FROM group_members WHERE id=$1',[g.members[0]])).order_state,'LOCKED');
   const mine=(await customer(g.id,g.tokens[0])).body.invoice;
   assert.equal(mine.status,'PAID');assert.equal(mine.invoiceUrl,undefined);
   assert.equal(Number((await one('SELECT count(*) AS n FROM shopify_webhook_receipts WHERE webhook_id=$1',[id])).n),1);
   assert.equal(out.body.status,'OPEN');
  });

  await t.test('manual check and the periodic sweep reconcile; concurrent checks record one payment',async()=>{
   const g=await approved(AREA.ashkelon,2,'15.00');
   await form('/admin/groups/'+g.id+'/invoices/issue',{payHours:'48',confirm:'yes'});
   const a=await latest(g.members[0]),b=await latest(g.members[1]);
   shopify.pay(a.draft_order_id);shopify.pay(b.draft_order_id);
   const checks=await Promise.all([...Array(4)].map(()=>api('/admin/api/groups/'+g.id+'/invoices/'+a.id+'/check',{})));
   assert.ok(checks.every(c=>c.body.status==='PAID'));
   await Promise.all([invoices.sweep(),invoices.sweep()]);
   for(const m of g.members){
    assert.equal((await latest(m)).status,'PAID');
    assert.equal((await all('SELECT 1 FROM member_payment_records WHERE member_id=$1 AND voided_at IS NULL',[m])).length,1);
   }
   // An invoice id of another group is not found through this group's routes.
   const other=await approved(AREA.ashdod,1,'15.00');
   const foreign=await api('/admin/api/groups/'+other.id+'/invoices/'+a.id+'/check',{});
   assert.equal(foreign.status,404);assert.equal(foreign.body.code,'INVOICE_NOT_FOUND');
   assert.match((await form('/admin/groups/'+g.id+'/invoices/'+a.id+'/check',{})).location,/invoiceNotice=checked/);
  });

  await t.test('payment correction expects the invoice total (products and shipping) after a paid invoice',async()=>{
   const g=await approved(AREA.beerSheva,1,'15.00');
   await api('/admin/api/groups/'+g.id+'/invoices/members/'+g.members[0],{});
   const row=await latest(g.members[0]);shopify.pay(row.draft_order_id);
   await api('/admin/api/groups/'+g.id+'/invoices/'+row.id+'/check',{});
   const correct=(amount:string)=>form('/admin/groups/'+g.id+'/members/'+g.members[0]+'/external-payment/correct',{reason:'תיקון סכום',attest:'yes',new_amount:amount,new_method:'CARD_EXTERNAL',new_receivedOn:'2026-12-01'});
   assert.match((await correct('625.00')).location,/orderError=INVALID_PAYMENT_RECORD/,'products only is not the invoice total');
   assert.equal((await all('SELECT 1 FROM member_payment_records WHERE member_id=$1 AND voided_at IS NOT NULL',[g.members[0]])).length,0,'nothing changed');
   assert.match((await correct('640.00')).location,/orderNotice=payment_corrected/);
   const active=await all('SELECT method,amount_agorot FROM member_payment_records WHERE member_id=$1 AND voided_at IS NULL',[g.members[0]]);
   assert.equal(active.length,1);assert.equal(Number(active[0].amount_agorot),64000);
   // Released and edited after that (a new cart): the invoice amount no longer applies; the order's current total does.
   assert.match((await form('/admin/groups/'+g.id+'/members/'+g.members[0]+'/external-payment/correct',{reason:'בוטל לבדיקה',attest:'yes'})).location,/orderNotice=payment_voided/);
   await f.db.query("UPDATE group_members SET cart_snapshot='[{\"variantId\":\"gid://shopify/ProductVariant/3\",\"quantity\":1,\"unitAgorot\":\"12500\"}]'::jsonb,pledged_total_agorot=12500 WHERE id=$1",[g.members[0]]);
   assert.match((await form('/admin/groups/'+g.id+'/members/'+g.members[0]+'/external-payment',{amount:'640.00',method:'CASH',receivedOn:'2026-12-01',attest:'yes'})).location,/orderError=INVALID_PAYMENT_RECORD/);
   assert.match((await form('/admin/groups/'+g.id+'/members/'+g.members[0]+'/external-payment',{amount:'125.00',method:'CASH',receivedOn:'2026-12-01',attest:'yes'})).location,/orderNotice=payment_recorded/);
   // Without any invoice, the order total is still the rule (unchanged behaviour).
   const plain=await approved(AREA.sderot,1);
   assert.match((await form('/admin/groups/'+plain.id+'/members/'+plain.members[0]+'/external-payment',{amount:'640.00',method:'CASH',receivedOn:'2026-12-01',attest:'yes'})).location,/orderError=INVALID_PAYMENT_RECORD/);
   assert.match((await form('/admin/groups/'+plain.id+'/members/'+plain.members[0]+'/external-payment',{amount:'625.00',method:'CASH',receivedOn:'2026-12-01',attest:'yes'})).location,/orderNotice=payment_recorded/);
   assert.match((await form('/admin/groups/'+plain.id+'/invoices/members/'+plain.members[0],{payHours:'48'})).location,/invoiceError=(ORDER_ALREADY_PAID|SHIPPING_NOT_SET)/);
  });

  await t.test('nothing logged or audited carries a link, contact details or cart contents',async()=>{
   const audit=JSON.stringify(await all("SELECT * FROM admin_audit WHERE action LIKE 'member.invoice_%' OR action='group.invoice_shipping'"));
   for(const text of [...logs,audit])for(const secret of ['https://','invoices/','@example.test','ProductVariant'])assert.ok(!text.includes(secret),'leaked '+secret);
   assert.ok(f.outbound.every(o=>o.url.startsWith(origin)),'no outbound request');
  });
 }finally{await f.close();}
});
