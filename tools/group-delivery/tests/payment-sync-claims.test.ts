// Migration 024: the payment record on the Shopify order (orderCreateManualPayment, no documented idempotency) is sent
// at most once per durable intent. Real Express app, real migrations on PGlite, real ShopifyOrders client against a fake
// Shopify Admin API (payments-fixture.ts); Cardcom is faked too. Nothing leaves the process.
//
// A second service instance is simulated by a second Payments object over the same database and the same Shopify
// gateway, with its own in-memory state (its own per-group guard), exactly what two Render instances share.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {paymentsFixture,timeline} from './payments-fixture.js';
import type {Database} from '../src/db.js';
import type {Payments} from '../src/payments.js';

const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));

test('Payment sync claims (024): one payment record per intent, never re-sent after an uncertain attempt',{timeout:600000},async t=>{
 const f=await paymentsFixture();
 const rows=async()=>(await f.db.query('SELECT c.* FROM group_payment_charges c ORDER BY c.created_at,c.id')).rows;
 const rowOf=async(id:string)=>(await f.db.query('SELECT * FROM group_payment_charges WHERE id=$1',[id])).rows[0];
 const pays=(orderId?:string)=>f.shopifyAdmin.state.requests.filter(r=>r.operation==='GroupDeliveryOrderPaid'&&(!orderId||r.variables.id===orderId)).length;
 const cardcomCharges=()=>f.cardcom.state.requests.filter(r=>r.path==='/api/v11/Transactions/Transaction').length;
 const order=(id:string)=>f.shopifyAdmin.state.orders.get(id)!;
 // Another instance: same database (or a failing view of it), same Shopify/Cardcom, separate in-memory state.
 const instance=(db:Database=f.db):Payments=>Object.assign(Object.create(Object.getPrototypeOf(f.payments)),f.payments,{running:new Map(),tasks:new Set(),db});
 const sync=(p:Payments,row:any)=>(p as any).syncPayment(row) as Promise<void>;
 // A group charged in Cardcom whose payment records Shopify refused (throttled): both rows SYNC_REQUIRED, nothing recorded.
 const charged=async()=>{
  f.shopifyAdmin.state.payMode='not-executed';
  const a=await f.join({quantity:2}),b=await f.join({quantity:2});
  const session=await f.login();
  assert.equal((await f.adminPost(session,'/admin/api/groups/'+a.group.publicId+'/approve')).status,200);
  await f.payments.idle();
  const [x,y]=await rows();
  assert.deepEqual([x.status,x.shopify_payment_state,x.shopify_sync_intent_open,x.shopify_sync_attempts,x.shopify_sync_outcome],['SUCCEEDED','SYNC_REQUIRED',false,1,'REFUSED:NOT_EXECUTED']);
  assert.equal(y.shopify_payment_state,'SYNC_REQUIRED');assert.equal(order(x.shopify_order_id).financial,'PENDING');
  f.shopifyAdmin.state.payMode='ok';
  return {id:a.group.publicId as string,session,x,y};
 };
 const reconcile=(session:{cookie:string;csrf:string},id:string)=>f.adminPost(session,'/admin/api/groups/'+id+'/charges/reconcile');
 const page=async(session:{cookie:string},id:string)=>(await fetch(f.cfg.origin+'/admin/groups/'+id,{headers:{Cookie:session.cookie}})).text();
 // Any wording that tells the owner to mark an order paid by hand (the imperative, or a conditional permission).
 const authorizesMarkPaid=(html:string)=>/סמנו|לסמן אותה כשולמה ידנית|רק אם אין בה|ואז הריצו/.test(html);
 // Simulated clock: claims/intents older than the lease or the review window.
 const ageClaims=()=>f.db.query("UPDATE group_payment_charges SET shopify_sync_claimed_at=NOW()-INTERVAL '10 minutes' WHERE shopify_payment_state='SYNCING'");
 const ageIntent=async(id:string)=>{
  // An open intent is immutable (trigger); paused only for this simulated clock change.
  await f.db.query('ALTER TABLE group_payment_charges DISABLE TRIGGER group_payment_charges_sync_transition');
  try{await f.db.query("UPDATE group_payment_charges SET shopify_sync_intent_at=NOW()-INTERVAL '16 minutes' WHERE id=$1",[id]);}
  finally{await f.db.query('ALTER TABLE group_payment_charges ENABLE TRIGGER group_payment_charges_sync_transition');}
 };
 t.beforeEach(async()=>{
  await f.db.query('TRUNCATE group_payment_charges, group_payment_reservations, group_members, delivery_groups, request_limits, admin_sessions, admin_audit CASCADE');
  f.cardcom.state.requests.length=0;f.cardcom.state.chargeModes.clear();
  Object.assign(f.shopifyAdmin.state,{createMode:'ok',payMode:'ok',statusMode:'ok',payHook:null});
  f.shopifyAdmin.state.requests.length=0;f.shopifyAdmin.state.orders.clear();f.logs.length=0;timeline.length=0;
 });
 try{
  await t.test('concurrent Process, Reconcile and a second instance (repeated owner clicks): exactly one payment record per order',async()=>{
   const {id,session,x,y}=await charged();
   const base=pays();
   f.shopifyAdmin.state.payHook=()=>delay(40);// keeps requests in flight while the others run
   const b=instance();
   await Promise.all([
    f.payments.processCharges(id),f.adminPost(session,'/admin/api/groups/'+id+'/charges/process'),reconcile(session,id),reconcile(session,id),
    b.processCharges(id),b.reconcile(id),sync(b,x),sync(b,y),sync(f.payments,x),sync(instance(),y),
    f.adminPost(session,'/admin/api/groups/'+id+'/charges/process'),reconcile(session,id)]);
   await f.payments.idle();await b.idle();
   assert.equal(pays()-base,2,'one payment record per order');
   for(const r of [x,y]){
    const now=await rowOf(r.id);
    assert.deepEqual([now.shopify_payment_state,now.shopify_sync_intent_open,now.shopify_sync_attempts,now.shopify_sync_claim_id],['SYNCED',false,2,null]);
    assert.equal(order(r.shopify_order_id).transactions.filter(tx=>tx.status==='SUCCESS').length,1);
    assert.ok(order(r.shopify_order_id).tags.includes('cardcom-tx-'+r.cardcom_transaction_id));
   }
   assert.equal(cardcomCharges(),2,'never charged again');
   // Repeated clicks afterwards: nothing more is sent.
   for(let i=0;i<3;i++){await f.payments.processCharges(id);await reconcile(session,id);}
   assert.equal(pays()-base,2);
  });
  await t.test('an answer arriving after the claim expired changes nothing; no second request; reconciliation finalizes from Shopify',async()=>{
   const {id,session,x,y}=await charged();
   let arrived!:()=>void,release!:()=>void;
   const reached=new Promise<void>(r=>arrived=r),gate=new Promise<void>(r=>release=r);
   f.shopifyAdmin.state.payHook=async orderId=>{if(orderId===x.shopify_order_id){arrived();await gate;}};
   const slow=instance(),late=sync(slow,x);
   await reached;// the request is at Shopify and has not been applied yet
   let now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_intent_open,now.shopify_sync_intent_id],['SYNCING',true,now.shopify_sync_claim_id]);
   await ageClaims();
   const other=instance();
   await other.processCharges(id);await other.idle();// sweeper + the other row
   now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_intent_open,now.shopify_sync_outcome,now.shopify_sync_claim_id],['SYNC_UNKNOWN',true,'LEASE_EXPIRED:AFTER_INTENT',null]);
   assert.equal((await rowOf(y.id)).shopify_payment_state,'SYNCED');
   await reconcile(session,id);
   assert.equal((await rowOf(x.id)).shopify_payment_state,'SYNC_UNKNOWN','Shopify shows nothing yet: still uncertain');
   assert.equal(pays(x.shopify_order_id),2,'the refused one and the in-flight one; nothing new');
   release();await late;
   now=await rowOf(x.id);
   assert.equal(now.shopify_payment_state,'SYNC_UNKNOWN','the late worker lost its claim: it cannot overwrite');
   assert.ok(f.logs.some(l=>/claim lost before it was finalized/.test(l)));
   const rec=await reconcile(session,id);
   assert.equal(rec.data.synced,1);
   now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_outcome,now.shopify_sync_attempts],['SYNCED','VERIFIED_PAID',2]);
   assert.equal(pays(x.shopify_order_id),2);assert.equal(order(x.shopify_order_id).transactions.length,1);
  });
  await t.test('crash before the request (claimed, no intent): kept while the lease runs, then released and sent once',async()=>{
   const {id,x}=await charged();
   const base=pays(x.shopify_order_id);
   await f.db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1",[x.id]);
   await f.payments.processCharges(id);await f.payments.idle();
   assert.equal((await rowOf(x.id)).shopify_payment_state,'SYNCING','another worker holds a live claim: left alone');
   assert.equal(pays(x.shopify_order_id),base);
   await ageClaims();
   await f.payments.processCharges(id);await f.payments.idle();
   const now=await rowOf(x.id);
   assert.equal(now.shopify_payment_state,'SYNCED');assert.equal(pays(x.shopify_order_id)-base,1);
  });
  for(const shopifyApplied of [false,true]){
   await t.test('crash after the intent ('+(shopifyApplied?'Shopify recorded it':'Shopify never got it')+'): SYNC_UNKNOWN, never re-sent',async()=>{
    const {id,session,x}=await charged();
    const claim=(await f.db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW()-INTERVAL '10 minutes' WHERE id=$1 RETURNING shopify_sync_claim_id",[x.id])).rows[0].shopify_sync_claim_id;
    await f.db.query("UPDATE group_payment_charges SET shopify_sync_intent_open=true,shopify_sync_intent_id=$2,shopify_sync_intent_at=NOW()-INTERVAL '20 minutes',shopify_sync_attempts=shopify_sync_attempts+1 WHERE id=$1",[x.id,claim]);
    if(shopifyApplied){const o=order(x.shopify_order_id);o.financial='PAID';o.outstanding='0.00';o.transactions.push({kind:'SALE',status:'SUCCESS'});}
    await f.payments.processCharges(id);await f.payments.idle();
    let now=await rowOf(x.id);
    if(shopifyApplied){assert.equal(now.shopify_payment_state,'SYNCED');assert.equal(now.shopify_sync_outcome,'VERIFIED_PAID');}
    else{
     // Swept to SYNC_UNKNOWN, then read: nothing in Shopify and the intent is older than the window -> owner review.
     assert.equal(now.shopify_payment_state,'SYNC_REVIEW');assert.equal(now.shopify_sync_review_code,'PAYMENT_NOT_FOUND');assert.equal(now.shopify_sync_intent_open,true);
     await reconcile(session,id);await f.payments.processCharges(id);
     now=await rowOf(x.id);assert.equal(now.shopify_payment_state,'SYNC_REVIEW');
    }
    assert.equal(f.shopifyAdmin.state.requests.filter(r=>r.operation==='GroupDeliveryOrderPaid'&&r.variables.id===x.shopify_order_id).length,1,'only the refused one from setup');
    const audits=(await f.db.query("SELECT detail,new_status FROM admin_audit WHERE action='charge.shopify_payment_sync' AND target=$1",[x.id])).rows;
    assert.ok(audits.some((a:any)=>a.detail==='LEASE_EXPIRED'&&a.new_status==='SYNC_UNKNOWN'),'attempt history audited');
   });
  }
  // Database failure at every boundary of one attempt (the statement fails before it runs, or runs and its answer is
  // lost). The failing worker gives up; the sweeper and normal runs follow. Never a second payment record.
  const boundaries:{name:string;sql:RegExp;mode:'before'|'after';payMode?:any;sentByWorker:number;final:string;total:number}[]=[
   {name:'claim (fails)',sql:/shopify_payment_state='SYNCING',shopify_sync_claim_id=\$2/,mode:'before',sentByWorker:0,final:'SYNCED',total:1},
   {name:'claim (committed, answer lost)',sql:/shopify_payment_state='SYNCING',shopify_sync_claim_id=\$2/,mode:'after',sentByWorker:0,final:'SYNCED',total:1},
   {name:'intent (fails)',sql:/shopify_sync_intent_open=true/,mode:'before',sentByWorker:0,final:'SYNCED',total:1},
   {name:'intent (committed, answer lost)',sql:/shopify_sync_intent_open=true/,mode:'after',sentByWorker:0,final:'SYNC_UNKNOWN',total:0},
   {name:'SYNCED after a recorded payment',sql:/shopify_payment_state='SYNCED',shopify_synced_at=NOW\(\),shopify_sync_claim_id=NULL/,mode:'before',sentByWorker:1,final:'SYNCED',total:1},
   {name:'SYNC_UNKNOWN after a lost answer',sql:/shopify_payment_state='SYNC_UNKNOWN',shopify_sync_claim_id=NULL/,mode:'before',payMode:'network',sentByWorker:1,final:'SYNC_UNKNOWN',total:1},
   {name:'closing the intent after a refusal',sql:/shopify_payment_state='SYNC_REQUIRED',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL,shopify_sync_intent_open=false/,mode:'before',payMode:'gateway-not-found',sentByWorker:1,final:'SYNC_UNKNOWN',total:1},
  ];
  for(const b of boundaries){
   await t.test('database failure at '+b.name+': at most one payment record',async()=>{
    const {id,session,x}=await charged();
    const base=pays(x.shopify_order_id);
    let left=1;
    const failing:Database={query:async(sql:string,values?:any[])=>{
     if(left>0&&b.sql.test(sql)){left--;if(b.mode==='after')await f.db.query(sql,values);throw Error('connection terminated');}
     return f.db.query(sql,values);
    },connect:()=>f.db.connect()};
    if(b.payMode)f.shopifyAdmin.state.payMode=b.payMode;
    await sync(instance(failing),await rowOf(x.id));
    assert.equal(left,0,'the boundary was reached');
    assert.equal(pays(x.shopify_order_id)-base,b.sentByWorker);
    f.shopifyAdmin.state.payMode='ok';
    await ageClaims();
    await f.payments.processCharges(id);await f.payments.idle();await reconcile(session,id);
    const now=await rowOf(x.id);
    assert.equal(now.shopify_payment_state,b.final);
    assert.equal(pays(x.shopify_order_id)-base,b.total,'payment records after the failure');
    assert.ok(order(x.shopify_order_id).transactions.filter(tx=>tx.status==='SUCCESS').length<=1);
    if(b.final==='SYNCED')assert.equal(order(x.shopify_order_id).financial,'PAID');
   });
  }
  await t.test('existing PAID order (owner marked it paid in Shopify): SYNCED without sending; conflicts go to review without sending',async()=>{
   const {id,session,x,y}=await charged();
   const base=pays();
   const ox=order(x.shopify_order_id);ox.financial='PAID';ox.outstanding='0.00';ox.transactions.push({kind:'SALE',status:'SUCCESS'});
   order(y.shopify_order_id).cancelledAt=new Date().toISOString();
   await f.payments.processCharges(id);await f.payments.idle();
   assert.deepEqual([(await rowOf(x.id)).shopify_payment_state,(await rowOf(x.id)).shopify_sync_outcome],['SYNCED','ALREADY_PAID']);
   assert.ok(ox.tags.includes('cardcom-tx-'+x.cardcom_transaction_id));
   const ry=await rowOf(y.id);
   assert.deepEqual([ry.shopify_payment_state,ry.shopify_sync_review_code,ry.shopify_sync_intent_open],['SYNC_REVIEW','ORDER_CANCELLED',false]);
   assert.equal(pays()-base,0,'nothing sent');
   await reconcile(session,id);assert.equal((await rowOf(y.id)).shopify_payment_state,'SYNC_REVIEW');assert.equal(pays()-base,0);
   const html=await(await fetch(f.cfg.origin+'/admin/groups/'+id,{headers:{Cookie:session.cookie}})).text();
   assert.match(html,/נדרשת בדיקה ידנית של התשלום בשופיפיי/);
  });
  for(const [setup,codeExpected] of [['transaction','TRANSACTION_EXISTS'],['outstanding','OUTSTANDING_MISMATCH'],['partial','ORDER_STATUS_PARTIALLY_PAID']] as const){
   await t.test('read before sending: '+codeExpected+' -> SYNC_REVIEW, nothing sent',async()=>{
    const {id,x}=await charged();
    const base=pays(),o=order(x.shopify_order_id);
    if(setup==='transaction')o.transactions.push({kind:'SALE',status:'PENDING'});
    if(setup==='outstanding')o.outstanding='1.00';
    if(setup==='partial'){o.financial='PARTIALLY_PAID';o.outstanding='1.00';}
    await f.payments.processCharges(id);await f.payments.idle();
    const now=await rowOf(x.id);
    assert.deepEqual([now.shopify_payment_state,now.shopify_sync_review_code],['SYNC_REVIEW',codeExpected]);
    assert.equal(pays(x.shopify_order_id),1,'only the refused setup request');assert.equal(pays()-base,1,'only the other order');
   });
  }
  await t.test('a Shopify read failure before sending releases the claim (SYNC_REQUIRED); nothing sent',async()=>{
   const {id,x}=await charged();
   const base=pays();
   f.shopifyAdmin.state.statusMode='network';
   await f.payments.processCharges(id);await f.payments.idle();
   const now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_outcome,now.shopify_sync_intent_open],['SYNC_REQUIRED','READ_FAILED:NETWORK',false]);
   assert.equal(pays()-base,0);
   f.shopifyAdmin.state.statusMode='ok';
   await f.payments.processCharges(id);await f.payments.idle();
   assert.equal((await rowOf(x.id)).shopify_payment_state,'SYNCED');assert.equal(pays()-base,2);
  });
  await t.test('transaction still PENDING after a lost answer: SYNC_UNKNOWN in the window, SYNC_REVIEW after it, SYNCED once settled; never re-sent',async()=>{
   f.shopifyAdmin.state.payMode='pending-transaction';
   const a=await f.join({quantity:2});await f.join({quantity:2});
   const session=await f.login();
   await f.adminPost(session,'/admin/api/groups/'+a.group.publicId+'/approve');await f.payments.idle();
   const id=a.group.publicId,[x]=await rows();
   f.shopifyAdmin.state.payMode='ok';
   assert.equal(x.shopify_payment_state,'SYNC_UNKNOWN');assert.equal(x.shopify_sync_outcome,'AMBIGUOUS:NETWORK');
   const sent=pays();assert.equal(sent,2);
   for(let i=0;i<3;i++){await reconcile(session,id);await f.payments.processCharges(id);}
   assert.equal((await rowOf(x.id)).shopify_payment_state,'SYNC_UNKNOWN');
   await ageIntent(x.id);
   await reconcile(session,id);
   let now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_review_code],['SYNC_REVIEW','TRANSACTION_NOT_SETTLED']);
   const o=order(x.shopify_order_id);o.transactions[0].status='SUCCESS';o.financial='PAID';o.outstanding='0.00';
   const rec=await reconcile(session,id);
   now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_review_code,now.shopify_sync_intent_open],['SYNCED',null,false]);
   assert.equal(rec.data.synced,1);assert.equal(pays(),sent,'never re-sent');assert.equal(cardcomCharges(),2);
  });
  await t.test('a top-level INTERNAL_SERVER_ERROR on the payment record is uncertain (SYNC_UNKNOWN), not a refusal; never re-sent',async()=>{
   const {id,session,x}=await charged();
   const base=pays(x.shopify_order_id);
   f.shopifyAdmin.state.payMode='internal-error';
   await f.payments.processCharges(id);await f.payments.idle();
   let now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_outcome,now.shopify_sync_intent_open],['SYNC_UNKNOWN','AMBIGUOUS:INVALID_RESPONSE',true]);
   f.shopifyAdmin.state.payMode='ok';
   await f.payments.processCharges(id);await f.payments.idle();await reconcile(session,id);
   now=await rowOf(x.id);
   assert.deepEqual([now.shopify_payment_state,now.shopify_sync_outcome],['SYNCED','VERIFIED_PAID'],'Shopify had applied it: finalized by reading');
   assert.equal(pays(x.shopify_order_id)-base,1);assert.equal(order(x.shopify_order_id).transactions.length,1);
  });
  await t.test('send deadline: a payment record is never put on the wire after it; throttling stays a definitive refusal',async()=>{
   const {x}=await charged();
   const orders=(f.payments as any).orders;
   const before=pays(x.shopify_order_id);
   await assert.rejects(orders.recordExternalPayment(x.shopify_order_id,new Date(),Date.now()-1),(e:any)=>e.kind==='NOT_SENT'&&!e.ambiguous);
   assert.equal(pays(x.shopify_order_id),before,'nothing sent');
   f.shopifyAdmin.state.payMode='not-executed';
   await assert.rejects(orders.recordExternalPayment(x.shopify_order_id,new Date(),Date.now()+30000),(e:any)=>e.kind==='NOT_EXECUTED'&&!e.ambiguous);
   f.shopifyAdmin.state.payMode='internal-error';
   await assert.rejects(orders.recordExternalPayment(x.shopify_order_id,new Date(),Date.now()+30000),(e:any)=>e.kind==='INVALID_RESPONSE'&&e.ambiguous);
  });
  await t.test('admin shows what was verified for each review reason, and never advice to mark paid',async()=>{
   const {id,session,x,y}=await charged();
   order(x.shopify_order_id).transactions.push({kind:'SALE',status:'PENDING'});
   order(y.shopify_order_id).cancelledAt=new Date().toISOString();
   await f.payments.processCharges(id);await f.payments.idle();
   const html=await(await fetch(f.cfg.origin+'/admin/groups/'+id,{headers:{Cookie:session.cookie}})).text();
   assert.ok(/לפני שנשלח רישום תשלום כבר הייתה בהזמנה עסקת תשלום\. בקשות רישום תשלום קודמות נדחו על ידי שופיפיי\. חסום לבדיקה\./.test(html));
   assert.ok(/ההזמנה בוטלה בשופיפיי\. בקשות רישום תשלום קודמות נדחו על ידי שופיפיי\. חסום לבדיקה\./.test(html));
   assert.match(html,/חסום לבדיקה\. ליד כל משתתף מופיע מה המערכת ראתה/);assert.ok(!authorizesMarkPaid(html));
  });
  await t.test('SYNC_UNKNOWN: the owner is told not to change the payment state; no manual-payment instructions',async()=>{
   f.shopifyAdmin.state.payMode='network';
   const a=await f.join({quantity:2});await f.join({quantity:2});
   const session=await f.login();
   await f.adminPost(session,'/admin/api/groups/'+a.group.publicId+'/approve');await f.payments.idle();
   const id=a.group.publicId;
   const summary=(await f.send('/admin/api/groups/'+id,undefined,{Cookie:session.cookie})).data.group.charges;
   assert.deepEqual([summary.syncRequired,summary.syncUnknown,summary.syncReview],[0,2,0]);
   const html=await page(session,id);
   assert.match(html,/אין לסמן את ההזמנות האלה כשולמות, לנסות לרשום עבורן תשלום שוב, לבצע החזר או לשנות בכל דרך אחרת את מצב התשלום שלהן/);
   assert.ok(!authorizesMarkPaid(html),'no manual-payment instruction while the outcome is unknown');
   assert.doesNotMatch(html,/חסום לבדיקה\. ליד כל משתתף/,'the review notice is not shown for unknown rows');
   assert.match(html,/בדיקה מול קארדקום ושופיפיי \(ללא חיוב\)/,'read-only reconciliation stays available');
  });
  await t.test('15-minute escalation: SYNC_REVIEW is blocked, does not authorize "mark as paid", is not retryable; repeated Reconcile never re-sends; Shopify PAID later finalizes without a payment record',async()=>{
   f.shopifyAdmin.state.payMode='network';
   const a=await f.join({quantity:2});await f.join({quantity:2});
   const session=await f.login();
   await f.adminPost(session,'/admin/api/groups/'+a.group.publicId+'/approve');await f.payments.idle();
   f.shopifyAdmin.state.payMode='ok';
   const id=a.group.publicId,[x,y]=await rows();
   const sent=pays();assert.equal(sent,2,'one ambiguous attempt per order');
   for(const r of [x,y])await ageIntent(r.id);
   await reconcile(session,id);
   for(const r of [x,y]){
    const now=await rowOf(r.id);
    assert.deepEqual([now.shopify_payment_state,now.shopify_sync_review_code,now.shopify_sync_intent_open,now.shopify_sync_attempts],['SYNC_REVIEW','PAYMENT_NOT_FOUND',true,1]);
   }
   const html=await page(session,id);
   assert.ok(!authorizesMarkPaid(html),'15 minutes, a PENDING order and no visible transaction do not authorize marking it paid');
   assert.match(html,/אין בכך הוכחה שבקשת הרישום הקודמת נכשלה\. נשלחו 1 בקשות רישום תשלום; ייתכן שהאחרונה נקלטה או עדיין תיקלט\. חסום לבדיקה\./);
   assert.match(html,/מחייב קודם הוכחה עצמאית שהוא בטוח, כולל אישור שאף בקשת רישום קודמת לא יכולה עוד להתבצע/);
   assert.doesNotMatch(html,/אין לסמן את ההזמנות האלה כשולמות/,'no unknown rows left');
   // Not retryable: repeated owner actions on both instances send nothing; the database refuses a way back.
   const other=instance();
   for(let i=0;i<5;i++){await reconcile(session,id);await f.payments.processCharges(id);await other.reconcile(id);await other.processCharges(id);}
   await f.payments.idle();await other.idle();
   assert.equal(pays(),sent,'never re-sent after an ambiguous first attempt');
   assert.equal((await rowOf(x.id)).shopify_sync_attempts,1);
   assert.equal((await f.db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1 AND shopify_payment_state IN ('NOT_STARTED','SYNC_REQUIRED') RETURNING id",[x.id])).rows.length,0,'not claimable');
   await assert.rejects(f.db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',shopify_sync_review_code=NULL WHERE id=$1",[x.id]));
   // Shopify itself shows the order paid in full (the earlier request completed): finalized by reading only.
   const o=order(x.shopify_order_id);o.financial='PAID';o.outstanding='0.00';o.transactions.push({kind:'SALE',status:'SUCCESS'});
   const rec=await reconcile(session,id);
   assert.equal(rec.data.synced,1);
   const done=await rowOf(x.id);
   assert.deepEqual([done.shopify_payment_state,done.shopify_sync_outcome,done.shopify_sync_review_code,done.shopify_sync_intent_open],['SYNCED','VERIFIED_PAID',null,false]);
   assert.equal(pays(),sent);assert.equal((await rowOf(y.id)).shopify_payment_state,'SYNC_REVIEW','the other stays blocked');
   const history=(await f.db.query("SELECT detail,new_status FROM admin_audit WHERE action='charge.shopify_payment_sync' AND target=$1",[x.id])).rows.map((r:any)=>r.detail+'>'+r.new_status).sort();
   assert.deepEqual(history,['AMBIGUOUS:NETWORK>SYNC_UNKNOWN','INTENT>SYNCING','PAYMENT_NOT_FOUND>SYNC_REVIEW','VERIFIED_PAID>SYNCED'],'durable audit trail');
  });
  await t.test('database rules: no way back to a sendable state, no claim takeover, old-release writes refused on claimed or uncertain rows',async()=>{
   const {x,y}=await charged();
   const q=(sql:string,values:any[]=[])=>f.db.query(sql,values);
   // The statements of the release before 024 (still running during a deploy overlap):
   const oldRequired="UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',updated_at=NOW() WHERE id=$1 AND status='SUCCEEDED' AND shopify_payment_state<>'SYNCED'";
   const oldSynced="UPDATE group_payment_charges SET shopify_payment_state='SYNCED',shopify_synced_at=NOW(),updated_at=NOW() WHERE id=$1 AND status='SUCCEEDED'";
   const claim=(await q("UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1 RETURNING shopify_sync_claim_id",[x.id])).rows[0].shopify_sync_claim_id;
   await assert.rejects(q(oldRequired,[x.id]),'old release cannot release a live claim');
   await assert.rejects(q(oldSynced,[x.id]),'old release cannot finalize a claimed row');
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_sync_claim_id=gen_random_uuid() WHERE id=$1",[x.id]),/claim takeover/);
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_sync_intent_open=true,shopify_sync_intent_id=gen_random_uuid(),shopify_sync_intent_at=NOW(),shopify_sync_attempts=shopify_sync_attempts+1 WHERE id=$1",[x.id]),/only under the current claim/);
   await q("UPDATE group_payment_charges SET shopify_sync_intent_open=true,shopify_sync_intent_id=$2,shopify_sync_intent_at=NOW(),shopify_sync_attempts=shopify_sync_attempts+1 WHERE id=$1",[x.id,claim]);
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL,shopify_sync_intent_open=false,shopify_sync_outcome='AMBIGUOUS:TIMEOUT' WHERE id=$1",[x.id]),/closes only/);
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL WHERE id=$1",[x.id]),'an open intent cannot become claimable');
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_sync_intent_id=gen_random_uuid() WHERE id=$1",[x.id]),/cannot change/);
   await q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_UNKNOWN',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL WHERE id=$1",[x.id]);
   for(const next of ['SYNC_REQUIRED','NOT_STARTED','SYNCING'])
    await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state=$2 WHERE id=$1",[x.id,next]),'SYNC_UNKNOWN -> '+next);
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_sync_intent_open=false WHERE id=$1",[x.id]));
   await assert.rejects(q(oldRequired,[x.id]));await assert.rejects(q(oldSynced,[x.id]),'old release cannot finalize an open intent');
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_sync_attempts=0 WHERE id=$1",[x.id]),/attempts decreased/);
   await q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REVIEW',shopify_sync_review_code='PAYMENT_NOT_FOUND' WHERE id=$1",[x.id]);
   for(const next of ['SYNC_REQUIRED','NOT_STARTED','SYNCING','SYNC_UNKNOWN'])
    await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state=$2,shopify_sync_review_code=NULL WHERE id=$1",[x.id,next]),'SYNC_REVIEW -> '+next);
   await q("UPDATE group_payment_charges SET shopify_payment_state='SYNCED',shopify_sync_review_code=NULL,shopify_sync_intent_open=false WHERE id=$1",[x.id]);
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED' WHERE id=$1",[x.id]),/SYNCED is final/);
   // Compatibility: on a claimable row the old release's statements still work (it is refused by Shopify anyway).
   await q(oldRequired,[y.id]);assert.equal((await rowOf(y.id)).shopify_payment_state,'SYNC_REQUIRED');
   // SYNC_UNKNOWN only from a sending claim; review needs its code.
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_UNKNOWN',shopify_sync_intent_open=true WHERE id=$1",[y.id]));
   await assert.rejects(q("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REVIEW' WHERE id=$1",[y.id]));
  });
 }finally{await f.close();}
});
