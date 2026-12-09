// Migration 031 (the group's invoice shipping amount, Shopify webhook receipts) on disposable databases built with the
// real migrations through 030, seeded with synthetic groups. It must change no existing value, keep the shipping amount
// the only one an invoice may carry, freeze it once invoices exist, keep webhook receipts unique, and be undone only by
// its manual rollback, which refuses once any group has a shipping amount. All data is synthetic.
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
 const db=await tempPGlite('m031-');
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
const FP='0123456789abcdef0123456789abcdef';
const table=async(db:PGlite,name:string)=>({
 columns:await rows(db,'SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name=$1 ORDER BY column_name',[name]),
 checks:await rows(db,'SELECT conname,pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid=$1::regclass ORDER BY conname',[name]),
 indexes:await rows(db,'SELECT indexname,indexdef FROM pg_indexes WHERE tablename=$1 ORDER BY indexname',[name]),
 triggers:await rows(db,'SELECT tgname FROM pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal ORDER BY tgname',[name]),
});
const data=async(db:PGlite)=>JSON.stringify({groups:await rows(db,'SELECT * FROM delivery_groups ORDER BY id'),members:await rows(db,'SELECT * FROM group_members ORDER BY id'),
 invoices:await rows(db,'SELECT * FROM member_draft_orders ORDER BY id')});
async function seed(db:PGlite){
 const groups:string[]=[],members:string[]=[];
 for(const [i,mode] of ['NONE','NONE','CARDCOM'].entries()){
  const g=randomUUID();groups.push(g);
  await db.query(`INSERT INTO delivery_groups(id,public_id,area_name,locality_key,threshold_agorot,pledged_total_agorot,status,expires_at,payment_mode)
   VALUES($1,$2,'אזור בדיקה','אזור בדיקה',10000,30000,'APPROVED',NOW()+INTERVAL '7 days',$3)`,[g,randomUUID(),mode]);
  for(let j=0;j<2;j++){
   const id=randomUUID();members.push(id);
   await db.query(`INSERT INTO group_members(id,group_id,email,phone,locality_key,cart_snapshot,pledged_total_agorot,token_hash)
    VALUES($1,$2,$3,$4,'אזור בדיקה',$5::jsonb,12500,$6)`,[id,g,'m031.'+i+j+'@example.test','+9725000001'+i+j,JSON.stringify([{variantId:'gid://shopify/ProductVariant/1',quantity:1,unitAgorot:'12500'}]),String(i*2+j).repeat(64)]);
  }
 }
 return {groups,members};
}
const NOW=Date.now();
const claim=(db:PGlite,member:string,group:string,shipping=1500)=>db.query(`INSERT INTO member_draft_orders(id,member_id,group_id,reference,status,amount_agorot,shipping_agorot,cart_fingerprint,pay_by,reserve_until,created_by,created_at,updated_at)
 VALUES($1,$2,$3,$4,'CREATING',$5,$6,$7,$8,$9,'session:0123456789ab',$10,$10)`,[randomUUID(),member,group,'r'+randomUUID().replace(/-/g,'').slice(0,20),12500+shipping,shipping,FP,
 new Date(NOW+48*3600000),new Date(NOW+2*3600000),new Date(NOW)]);
const setShipping=(db:PGlite,group:string,agorot:number|null)=>db.query(`UPDATE delivery_groups SET invoice_shipping_agorot=$2,invoice_shipping_set_at=${agorot===null?'NULL':'NOW()'},invoice_shipping_set_by=${agorot===null?'NULL':"'session:test'"} WHERE id=$1`,[group,agorot]);

test('Migration 031 on a database through 030',{timeout:300000},async t=>{
 const db=await through('030_member_draft_orders.sql');
 const ids=await seed(db);
 const before=await data(db),invoicesBefore=await table(db,'member_draft_orders');
 await t.test('applied by the start-up runner: registered once, no existing value changed, 030 untouched',async()=>{
  await migrate(wrap(db));
  assert.ok((await rows(db,'SELECT name FROM schema_migrations')).some(r=>r.name==='031_group_invoice_shipping.sql'));
  const after=JSON.parse(await data(db));
  for(const g of after.groups){
   assert.equal(g.invoice_shipping_agorot,null);assert.equal(g.invoice_shipping_set_at,null);assert.equal(g.invoice_shipping_set_by,null);
   delete g.invoice_shipping_agorot;delete g.invoice_shipping_set_at;delete g.invoice_shipping_set_by;
  }
  assert.equal(JSON.stringify(after),before,'no existing row or value changed');
  const now=await table(db,'member_draft_orders');
  assert.deepEqual(now.columns,invoicesBefore.columns);assert.deepEqual(now.checks,invoicesBefore.checks);assert.deepEqual(now.indexes,invoicesBefore.indexes);
  assert.deepEqual(now.triggers.map((x:any)=>x.tgname),[...invoicesBefore.triggers.map((x:any)=>x.tgname),'member_draft_orders_shipping'].sort());
  await migrate(wrap(db));
 });
 await t.test('an invoice needs its group\'s stored shipping amount, exactly',async()=>{
  await assert.rejects(claim(db,ids.members[0],ids.groups[0]),/must be the group's shipping amount/,'no amount set');
  await setShipping(db,ids.groups[0],1500);
  await assert.rejects(claim(db,ids.members[0],ids.groups[0],2000),/must be the group's shipping amount/);
  await claim(db,ids.members[0],ids.groups[0],1500);
 });
 await t.test('the amount is frozen once an invoice exists, and stays valid',async()=>{
  await assert.rejects(setShipping(db,ids.groups[0],2000),/invoices of this group already exist/);
  await assert.rejects(setShipping(db,ids.groups[0],null),/invoices of this group already exist/);
  // A group without live or paid invoices can still change it.
  await setShipping(db,ids.groups[1],900);await setShipping(db,ids.groups[1],1000);await setShipping(db,ids.groups[1],null);
  // Only FAILED invoices: no longer frozen.
  await setShipping(db,ids.groups[1],700);await claim(db,ids.members[2],ids.groups[1],700);
  await db.query("UPDATE member_draft_orders SET status='FAILED',closed_at=NOW(),close_reason='DRAFT_REJECTED',updated_at=NOW() WHERE member_id=$1",[ids.members[2]]);
  await setShipping(db,ids.groups[1],800);
  for(const [agorot,set] of [[-1,true],[100001,true],[500,false]] as const)
   await assert.rejects(db.query(`UPDATE delivery_groups SET invoice_shipping_agorot=$2${set?",invoice_shipping_set_at=NOW(),invoice_shipping_set_by='session:test'":',invoice_shipping_set_at=NULL'} WHERE id=$1`,[ids.groups[1],agorot]),/delivery_groups_invoice_shipping/);
  await assert.rejects(setShipping(db,ids.groups[2],1500),/delivery_groups_invoice_shipping/,'card groups have none');
 });
 await t.test('webhook receipts: one row per delivery id, shapes checked',async()=>{
  await db.query("INSERT INTO shopify_webhook_receipts(webhook_id,topic) VALUES('b7c1-42aa','orders/paid')");
  await assert.rejects(db.query("INSERT INTO shopify_webhook_receipts(webhook_id,topic) VALUES('b7c1-42aa','orders/paid')"),/duplicate key/);
  await assert.rejects(db.query("INSERT INTO shopify_webhook_receipts(webhook_id,topic) VALUES('bad id','orders/paid')"),/webhook_id_check/);
  await assert.rejects(db.query("INSERT INTO shopify_webhook_receipts(webhook_id,topic) VALUES('ok-1','Orders/Paid')"),/topic_check/);
 });
 await db.close();
});

test('Manual rollback of 031 (ops/rollback-031-group-invoice-shipping.sql)',{timeout:300000},async t=>{
 const script=await readFile(new URL('../ops/rollback-031-group-invoice-shipping.sql',import.meta.url),'utf8');
 const rollback=async(db:PGlite)=>{try{await db.exec(script);}catch(e){await db.exec('ROLLBACK').catch(()=>{});throw e;}};
 await t.test('refused, changing nothing, while a group has a shipping amount',async()=>{
  const db=await through('031_group_invoice_shipping.sql');const ids=await seed(db);
  await setShipping(db,ids.groups[0],1500);
  const s=await table(db,'delivery_groups'),d=await data(db);
  await assert.rejects(rollback(db),/rollback 031 refused/);
  assert.deepEqual(await table(db,'delivery_groups'),s);assert.equal(await data(db),d);
  await db.close();
 });
 await t.test('otherwise restores the 030 schema exactly; 031 then applies again; rollback 030 waits for it',async()=>{
  const db=await through('030_member_draft_orders.sql');await seed(db);
  const groups=await table(db,'delivery_groups'),invoices=await table(db,'member_draft_orders'),d=await data(db);
  await migrate(wrap(db));
  await assert.rejects(db.exec(await readFile(new URL('../ops/rollback-030-member-draft-orders.sql',import.meta.url),'utf8')).catch(async e=>{await db.exec('ROLLBACK').catch(()=>{});throw e;}),/roll back 031 first/);
  await rollback(db);
  assert.deepEqual(await table(db,'delivery_groups'),groups);assert.deepEqual(await table(db,'member_draft_orders'),invoices);
  assert.equal(await data(db),d);
  assert.equal((await rows(db,"SELECT to_regclass('shopify_webhook_receipts') AS t"))[0].t,null);
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('member_draft_orders_shipping','delivery_groups_invoice_shipping_guard')"))[0].n,0);
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='031_group_invoice_shipping.sql'"))[0].n,0);
  await migrate(wrap(db));
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='031_group_invoice_shipping.sql'"))[0].n,1,'031 re-applied');
  await db.close();
 });
});
