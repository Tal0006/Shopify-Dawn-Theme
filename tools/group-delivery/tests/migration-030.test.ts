// Migration 030 (Shopify Draft Order invoices) on disposable databases built with the real migrations up to 024
// (production's schema; 019-023 and 025-029 do not exist on this branch) and seeded with production-shaped orders and
// payment records. It must change no existing value, keep every existing payment method, add SHOPIFY_CHECKOUT, enforce
// the invoice lifecycle in the database, match a fresh database exactly, fail as a whole on an unexpected method check,
// and be undone only by the manual rollback script, which refuses once invoices or SHOPIFY_CHECKOUT payments exist.
// All data is synthetic.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {migrate} from '../src/db.js';
import {tempPGlite} from './temp-db.js';

const MIG=new URL('../migrations/',import.meta.url);
const files=async()=>(await readdir(MIG)).filter(n=>/^\d+.*\.sql$/.test(n)).sort();
async function through(last:string){
 const db=await tempPGlite('m030-');
 await db.query('CREATE TABLE IF NOT EXISTS schema_migration_lock (id integer PRIMARY KEY)');
 await db.query('INSERT INTO schema_migration_lock(id) VALUES(1) ON CONFLICT DO NOTHING');
 await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
 for(const name of await files()){
  if(name>last)break;
  await db.exec('BEGIN;'+await readFile(new URL(name,MIG),'utf8')+';COMMIT;');
  await db.query('INSERT INTO schema_migrations(name) VALUES($1)',[name]);
 }
 return db;
}
const run=(db:PGlite)=>async(s:string,v?:any[]):Promise<any>=>v?db.query(s,v):(await db.exec(s)).at(-1)||{rows:[]};
const wrap=(db:PGlite):any=>({query:run(db),connect:async()=>({query:run(db),release(){}})});
const rows=async(db:PGlite,sql:string,v:any[]=[])=>(await db.query(sql,v)).rows as any[];
const METHODS_018=['CASH','BANK_TRANSFER','BIT','PAYBOX','CARD_EXTERNAL','OTHER'];
const SESSION='session:0123456789ab';
const FP='0123456789abcdef0123456789abcdef';
const table=async(db:PGlite,name:string)=>({
 columns:await rows(db,'SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name=$1 ORDER BY column_name',[name]),
 checks:await rows(db,'SELECT conname,pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid=$1::regclass ORDER BY conname',[name]),
 indexes:await rows(db,'SELECT indexname,indexdef FROM pg_indexes WHERE tablename=$1 ORDER BY indexname',[name]),
 triggers:await rows(db,'SELECT tgname FROM pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal ORDER BY tgname',[name]),
});
const schema=async(db:PGlite)=>({records:await table(db,'member_payment_records'),invoices:await table(db,'member_draft_orders')});
// 031 (applied by the same runner) adds the invoice_shipping_* columns to groups; they are compared in migration-031.test.ts.
const fingerprint=async(db:PGlite)=>JSON.stringify({
 groups:(await rows(db,'SELECT * FROM delivery_groups ORDER BY id')).map(({invoice_shipping_agorot,invoice_shipping_set_at,invoice_shipping_set_by,...g})=>g),members:await rows(db,'SELECT * FROM group_members ORDER BY id'),
 records:await rows(db,'SELECT * FROM member_payment_records ORDER BY id'),carts:await rows(db,'SELECT * FROM member_cart_versions ORDER BY id')});

// Two groups with orders and one payment record per 018 method (one of them voided and replaced), as production holds.
async function seed(db:PGlite){
 const groups=[randomUUID(),randomUUID()],members:string[]=[];
 for(const [i,g] of groups.entries())
  await db.query(`INSERT INTO delivery_groups(id,public_id,area_name,locality_key,threshold_agorot,pledged_total_agorot,status,expires_at)
   VALUES($1,$2,'אזור בדיקה','אזור בדיקה',10000,30000,$3,NOW()+INTERVAL '7 days')`,[g,randomUUID(),i?'OPEN':'APPROVED']);
 for(let i=0;i<8;i++){
  const id=randomUUID();members.push(id);
  await db.query(`INSERT INTO group_members(id,group_id,email,phone,locality_key,cart_snapshot,pledged_total_agorot,token_hash)
   VALUES($1,$2,$3,$4,'אזור בדיקה',$5::jsonb,12500,$6)`,
   [id,groups[i<7?0:1],'m030.'+i+'@example.test','+97250000000'+i,JSON.stringify([{variantId:'gid://shopify/ProductVariant/1',quantity:1,unitAgorot:'12500'}]),String(i).repeat(64)]);
 }
 const record=async(member:string,method:string,extra:{voided?:boolean;replaces?:string}={})=>{
  const id=randomUUID();
  await db.query(`INSERT INTO member_payment_records(id,member_id,group_id,amount_agorot,method,received_on,reference,cart_fingerprint,attested_by,voided_at,voided_by,void_reason,replaces_id)
   VALUES($1,$2,$3,12500,$4,'2026-11-20','קבלה 1',$5,$6,$7,$8,$9,$10)`,
   [id,member,groups[0],method,FP,SESSION,extra.voided?new Date():null,extra.voided?SESSION:null,extra.voided?'נרשם בטעות':null,extra.replaces??null]);
  return id;
 };
 const wrong=await record(members[0],'CASH',{voided:true});
 await record(members[0],'BANK_TRANSFER',{replaces:wrong});
 for(const [i,m] of METHODS_018.entries())if(m!=='BANK_TRANSFER')await record(members[i+1],m);
 return {groups,members};
}
type Ids={groups:string[];members:string[]};
const NOW=Date.parse('2026-12-09T10:00:00Z');
const at=(minutes:number)=>new Date(NOW+minutes*60000);
// A new invoice claim (always CREATING). over: column overrides.
const claim=async(db:PGlite,member:string,group:string,over:Record<string,unknown>={})=>{
 const v:Record<string,unknown>={id:randomUUID(),member_id:member,group_id:group,reference:'r'+randomUUID().replace(/-/g,'').slice(0,20),status:'CREATING',
  amount_agorot:14000,shipping_agorot:1500,cart_fingerprint:FP,pay_by:at(48*60),reserve_until:at(24*60),created_by:SESSION,created_at:at(0),updated_at:at(0),...over};
 const keys=Object.keys(v);
 // 031: an invoice carries its group's stored shipping amount (set here the first time, as the owner would).
 await db.query("UPDATE delivery_groups SET invoice_shipping_agorot=$2,invoice_shipping_set_at=NOW(),invoice_shipping_set_by='session:test' WHERE id=$1 AND invoice_shipping_agorot IS NULL",[group,v.shipping_agorot]).catch(()=>{});
 await db.query('INSERT INTO member_draft_orders('+keys.join(',')+') VALUES('+keys.map((_,i)=>'$'+(i+1)).join(',')+')',Object.values(v));
 return v.id as string;
};
const set=(db:PGlite,id:string,sql:string,v:any[]=[])=>db.query('UPDATE member_draft_orders SET '+sql+' WHERE id=$1',[id,...v]);
let draftN=100;
const open=(db:PGlite,id:string)=>set(db,id,"status='OPEN',draft_order_id=$2,invoice_url=$3,opened_at=$4,updated_at=$4",
 ['gid://shopify/DraftOrder/'+(++draftN),'https://example.myshopify.com/1/invoices/synthetic'+draftN,at(1)]);
const pay=(db:PGlite,id:string,order:string)=>set(db,id,"status='PAID',shopify_order_id=$2,invoice_url=NULL,paid_at=$3,closed_at=$3,close_reason='PAID',updated_at=$3",[order,at(30)]);

test('Migration 030 on a production-shaped 001-024 database',{timeout:300000},async t=>{
 const db=await through('024_payment_sync_claims.sql');
 const ids=await seed(db);
 const before=await fingerprint(db);
 assert.equal((await rows(db,"SELECT count(*)::int AS n FROM pg_constraint WHERE conname='member_payment_records_method_check'"))[0].n,1,'018 inline check has the expected name');
 await t.test('applied by the start-up runner across the numbering gap: registered once, no existing value changed',async()=>{
  await migrate(wrap(db));
  const all=await files(),applied=(await rows(db,'SELECT name FROM schema_migrations ORDER BY name')).map(r=>r.name);
  assert.deepEqual(applied,all,'every file applied once, 030 right after 024');
  assert.ok(applied.includes('030_member_draft_orders.sql')&&!applied.some(n=>/^0(19|2[0-35-9])_/.test(n)),'019-023 and 025-029 are absent here');
  assert.equal(await fingerprint(db),before,'no existing row or value changed');
  await migrate(wrap(db));
  assert.equal((await rows(db,'SELECT count(*)::int AS n FROM schema_migrations'))[0].n,all.length,'a second start applies nothing');
 });
 await t.test('payment methods: all 018 methods still accepted, SHOPIFY_CHECKOUT added, anything else refused',async()=>{
  const add=(method:string,member=ids.members[7])=>db.query(`INSERT INTO member_payment_records(id,member_id,group_id,amount_agorot,method,received_on,cart_fingerprint,attested_by)
   VALUES($1,$2,$3,12500,$4,'2026-12-01',$5,$6)`,[randomUUID(),member,ids.groups[1],method,FP,SESSION]);
  const def=(await rows(db,"SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='member_payment_records_method_check'"))[0].d;
  for(const m of [...METHODS_018,'SHOPIFY_CHECKOUT'])assert.ok(def.includes("'"+m+"'"),m);
  await assert.rejects(add('PAYPAL'),/method_check/);
  await add('SHOPIFY_CHECKOUT');
  await assert.rejects(add('CASH'),/member_payment_records_active/,'still one active record per order');
 });
 await t.test('same schema as a fresh database migrated from scratch',async()=>{
  const fresh=await tempPGlite('m030-fresh-');
  await migrate(wrap(fresh));
  assert.deepEqual(await schema(fresh),await schema(db));
  await fresh.close();
 });
 await t.test('re-running the 030 file itself changes nothing',async()=>{
  const s=await schema(db);
  await db.exec('BEGIN;'+await readFile(new URL('030_member_draft_orders.sql',MIG),'utf8')+';COMMIT;');
  assert.deepEqual(await schema(db),s);
 });
 await db.close();
});

test('Migration 030 fails as a whole when another check still limits the payment method',{timeout:120000},async()=>{
 const db=await through('024_payment_sync_claims.sql');
 await db.exec("ALTER TABLE member_payment_records ADD CONSTRAINT legacy_method CHECK(method IN ('CASH','BANK_TRANSFER','BIT','PAYBOX','CARD_EXTERNAL','OTHER'))");
 const s0=await table(db,'member_payment_records');
 await assert.rejects(migrate(wrap(db)),/030: an unexpected check constraint/);
 assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='030_member_draft_orders.sql'"))[0].n,0);
 assert.deepEqual(await table(db,'member_payment_records'),s0,'nothing applied');
 assert.equal((await rows(db,"SELECT to_regclass('member_draft_orders') AS t"))[0].t,null,'no table');
 await db.close();
});

test('Migration 030 invoice rules: constraints, uniqueness and lifecycle',{timeout:300000},async t=>{
 const db=await through('024_payment_sync_claims.sql');
 const ids=await seed(db);
 await migrate(wrap(db));
 const [g,other]=ids.groups,m=ids.members;
 await t.test('a valid claim; invalid values are refused',async()=>{
  const id=await claim(db,m[1],g);
  assert.equal((await rows(db,'SELECT status FROM member_draft_orders WHERE id=$1',[id]))[0].status,'CREATING');
  // 031's insert trigger (the group's shipping amount) may refuse a wrong shipping amount before 030's checks do.
  const bad:[Record<string,unknown>,RegExp][]=[
   [{reference:'UPPER-CASE-REF'},/reference_check/],[{reference:'short'},/reference_check/],
   [{amount_agorot:0},/amount_agorot_check/],[{shipping_agorot:-1},/shipping_agorot_check|group's shipping amount/],
   [{shipping_agorot:14000},/shipping_within_amount|group's shipping amount/],[{reserve_until:at(49*60)},/deadlines/],[{pay_by:at(0)},/deadlines/],
   [{cart_fingerprint:'abc'},/cart_fingerprint_check/],[{created_by:'x'},/created_by_check/],
   [{status:'OPEN',draft_order_id:'gid://shopify/DraftOrder/1',invoice_url:'https://example.myshopify.com/i',opened_at:at(0)},/must start CREATING/],
   [{draft_order_id:'gid://shopify/DraftOrder/1'},/member_draft_orders_state/],
   [{member_id:m[7]},/does not belong to the group/],[{member_id:randomUUID()},/does not belong|foreign key/],
  ];
  for(const [over,error] of bad)await assert.rejects(claim(db,m[2],g,over),error,JSON.stringify(over));
 });
 await t.test('one live invoice per order; a new one only after the previous one ended',async()=>{
  const first=await claim(db,m[3],g);
  await assert.rejects(claim(db,m[3],g),/member_draft_orders_one_live/);
  await set(db,first,"status='FAILED',closed_at=$2,close_reason='DRAFT_REJECTED',updated_at=$2",[at(1)]);
  const second=await claim(db,m[3],g);
  await set(db,second,"status='REVIEW',review_code='MULTIPLE_MATCHES',updated_at=$2",[at(2)]);
  await assert.rejects(claim(db,m[3],g),/member_draft_orders_one_live/,'REVIEW is live');
  const r=await claim(db,m[4],g);
  await assert.rejects(claim(db,m[5],g,{reference:(await rows(db,'SELECT reference FROM member_draft_orders WHERE id=$1',[r]))[0].reference}),/reference_key/,'references are unique');
 });
 await t.test('Shopify ids are unique: one draft per invoice row, one paid order per invoice',async()=>{
  const a=await claim(db,m[5],g),b=await claim(db,m[6],g);
  await open(db,a);
  const draft=(await rows(db,'SELECT draft_order_id FROM member_draft_orders WHERE id=$1',[a]))[0].draft_order_id;
  await assert.rejects(set(db,b,"status='OPEN',draft_order_id=$2,invoice_url='https://example.myshopify.com/x',opened_at=$3,updated_at=$3",[draft,at(1)]),/draft_order_id_key/);
  await open(db,b);
  await pay(db,a,'gid://shopify/Order/5001');
  await assert.rejects(pay(db,b,'gid://shopify/Order/5001'),/shopify_order_id_key/);
  await pay(db,b,'gid://shopify/Order/5002');
 });
 await t.test('lifecycle: allowed paths work, everything else is refused',async()=>{
  const id=await claim(db,m[1],other).catch(()=>null);
  assert.equal(id,null,'member 1 belongs to the first group only');
  const x=(await rows(db,"SELECT id FROM member_draft_orders WHERE member_id=$1 AND status='CREATING'",[m[1]]))[0].id;
  await assert.rejects(set(db,x,"status='PAID',shopify_order_id='gid://shopify/Order/9',paid_at=$2,closed_at=$2,updated_at=$2",[at(1)]),/CREATING may not become PAID/);
  await assert.rejects(set(db,x,"status='OPEN',draft_order_id='gid://shopify/DraftOrder/77',opened_at=$2,updated_at=$2",[at(1)]),/member_draft_orders_state/,'OPEN needs the invoice link');
  await assert.rejects(set(db,x,"status='OPEN',draft_order_id='gid://shopify/DraftOrder/77',invoice_url='http://example.myshopify.com/1',opened_at=$2,updated_at=$2",[at(1)]),/invoice_url_check/,'https only');
  await open(db,x);
  await assert.rejects(set(db,x,"status='DELETED',invoice_url=NULL,closed_at=$2,close_reason='PAY_BY_PASSED',updated_at=$2",[at(2)]),/OPEN may not become DELETED/,'a deletion intent comes first');
  await assert.rejects(set(db,x,'updated_at=$2',[at(-1)]),/(updated_at moved backwards|member_draft_orders_times)/);
  await set(db,x,"status='DELETING',updated_at=$2",[at(3)]);
  await assert.rejects(set(db,x,"status='OPEN',updated_at=$2",[at(4)]),/DELETING may not become OPEN/,'an invoice past its deadline is never reopened');
  await assert.rejects(set(db,x,"status='DELETED',closed_at=$2,close_reason='PAY_BY_PASSED',updated_at=$2",[at(4)]),/member_draft_orders_state/,'the link is cleared when final');
  await set(db,x,"status='DELETED',invoice_url=NULL,closed_at=$2,close_reason='PAY_BY_PASSED',updated_at=$2",[at(4)]);
  for(const change of ["status='OPEN'","close_reason='OTHER_REASON'","updated_at=updated_at+INTERVAL '1 minute'"])
   await assert.rejects(set(db,x,change),/DELETED is final/,change);
  // DELETING can still end PAID (the customer paid just before the deletion), and REVIEW can go back to OPEN.
  const y=await claim(db,m[2],g);await open(db,y);
  await set(db,y,"status='DELETING',updated_at=$2",[at(3)]);
  await pay(db,y,'gid://shopify/Order/5003');
  await assert.rejects(set(db,y,"status='REVIEW',review_code='LATE_PAYMENT'"),/PAID is final/);
  const z=(await rows(db,"SELECT id FROM member_draft_orders WHERE member_id=$1 AND status='REVIEW'",[m[3]]))[0].id;
  await assert.rejects(set(db,z,"status='OPEN',draft_order_id='gid://shopify/DraftOrder/900',invoice_url='https://example.myshopify.com/z',opened_at=$2,updated_at=$2",[at(3)]),/member_draft_orders_review/,'review code cleared on leaving REVIEW');
  await set(db,z,"status='OPEN',review_code=NULL,draft_order_id='gid://shopify/DraftOrder/900',invoice_url='https://example.myshopify.com/z',opened_at=$2,updated_at=$2",[at(3)]);
  await assert.rejects(set(db,z,"status='REVIEW'"),/member_draft_orders_review/,'REVIEW needs a code');
 });
 await t.test('frozen data and kept history',async()=>{
  const id=(await rows(db,"SELECT id FROM member_draft_orders WHERE status='OPEN' LIMIT 1"))[0].id;
  for(const change of ['amount_agorot=amount_agorot+1','shipping_agorot=0',"cart_fingerprint='ffffffffffffffffffffffffffffffff'","reference='zzzzzzzzzzzzzzzz'","created_by='session:ffffffffffff'"])
   await assert.rejects(set(db,id,change),/frozen/,change);
  await assert.rejects(set(db,id,"draft_order_id='gid://shopify/DraftOrder/999999'"),/draft order id never changes/);
  await set(db,id,'pay_by=pay_by+INTERVAL \'1 day\',reserve_until=reserve_until+INTERVAL \'1 hour\',updated_at=updated_at');
  await assert.rejects(set(db,id,"reserve_until=pay_by+INTERVAL '1 minute'"),/deadlines/,'reserve_until never after pay_by');
  await assert.rejects(db.query('DELETE FROM member_draft_orders WHERE id=$1',[id]),/cannot be deleted/);
  const member=(await rows(db,'SELECT member_id FROM member_draft_orders WHERE id=$1',[id]))[0].member_id;
  await assert.rejects(db.query('DELETE FROM group_members WHERE id=$1',[member]),/foreign key|violates/,'an order with invoices cannot be deleted');
 });
 await db.close();
});

test('Manual rollback of 030 (ops/rollback-030-member-draft-orders.sql)',{timeout:300000},async t=>{
 const script=await readFile(new URL('../ops/rollback-030-member-draft-orders.sql',import.meta.url),'utf8');
 const script031=await readFile(new URL('../ops/rollback-031-group-invoice-shipping.sql',import.meta.url),'utf8');
 const exec=async(db:PGlite,sql:string)=>{try{await db.exec(sql);}catch(e){await db.exec('ROLLBACK').catch(()=>{});throw e;}};
 // 031 is rolled back first (it refuses while a group has a shipping amount; these databases have none).
 const rollback=async(db:PGlite)=>{
  if((await rows(db,"SELECT 1 FROM schema_migrations WHERE name='031_group_invoice_shipping.sql'")).length&&!(await rows(db,'SELECT 1 FROM delivery_groups WHERE invoice_shipping_agorot IS NOT NULL')).length)await exec(db,script031);
  await exec(db,script);
 };
 await t.test('refused, changing nothing, once an invoice exists',async()=>{
  const db=await through('024_payment_sync_claims.sql');const ids=await seed(db);await migrate(wrap(db));
  await claim(db,ids.members[1],ids.groups[0]);
  const s=await schema(db);
  // With 031 applied the group has a shipping amount, so 031 cannot be rolled back and 030 refuses first.
  await assert.rejects(rollback(db),/rollback refused: (draft order invoices exist|roll back 031 first)/);
  assert.deepEqual(await schema(db),s);
  await db.close();
 });
 await t.test('refused once a SHOPIFY_CHECKOUT payment exists',async()=>{
  const db=await through('024_payment_sync_claims.sql');const ids=await seed(db);await migrate(wrap(db));
  await db.query(`INSERT INTO member_payment_records(id,member_id,group_id,amount_agorot,method,received_on,cart_fingerprint,attested_by)
   VALUES($1,$2,$3,12500,'SHOPIFY_CHECKOUT','2026-12-01',$4,$5)`,[randomUUID(),ids.members[7],ids.groups[1],FP,SESSION]);
  await assert.rejects(rollback(db),/SHOPIFY_CHECKOUT/);
  await db.close();
 });
 await t.test('before any invoice: restores the 018 rules exactly, keeps every value; 030 then applies again',async()=>{
  const db=await through('024_payment_sync_claims.sql');await seed(db);
  const old=await table(db,'member_payment_records'),data=await fingerprint(db);
  await migrate(wrap(db));
  await rollback(db);
  assert.deepEqual(await table(db,'member_payment_records'),old,'018 method check restored');
  assert.equal((await rows(db,"SELECT to_regclass('member_draft_orders') AS t"))[0].t,null);
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'member_draft_orders_%'"))[0].n,0);
  assert.equal(await fingerprint(db),data);
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='030_member_draft_orders.sql'"))[0].n,0);
  await migrate(wrap(db));
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='030_member_draft_orders.sql'"))[0].n,1,'030 re-applied');
  await db.close();
 });
});
