// Migration 024 (payment sync claims) on a disposable database built with the real migrations 001-018 (production's
// current schema) and charge rows shaped like production in every payment state. It must change no existing value,
// leave every existing row valid and claimable as before, match a fresh 001-024 database exactly, fail as a whole
// (nothing applied) if the 008 state check is not the expected one, and be undone only by the manual rollback script,
// which refuses while any synchronization is claimed, uncertain or under review.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {migrate} from '../src/db.js';

const MIG=new URL('../migrations/',import.meta.url);
const files=async()=>(await readdir(MIG)).filter(n=>/^\d+.*\.sql$/.test(n)).sort();
async function through(last:string){
 const db=new PGlite(await mkdtemp(join(tmpdir(),'m024-')));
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
const OLD_COLUMNS='id,status,shopify_payment_state,shopify_synced_at,shopify_order_id,cardcom_transaction_id,amount_agorot,attempts,failure_code,completed_at,shopify_cancel_state,updated_at';
const fingerprint=async(db:PGlite)=>JSON.stringify(await rows(db,'SELECT '+OLD_COLUMNS+' FROM group_payment_charges ORDER BY id'));
const schema=async(db:PGlite)=>({
 columns:await rows(db,"SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns WHERE table_name='group_payment_charges' ORDER BY column_name"),
 checks:await rows(db,"SELECT conname,pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid='group_payment_charges'::regclass ORDER BY conname"),
 indexes:await rows(db,"SELECT indexname,indexdef FROM pg_indexes WHERE tablename='group_payment_charges' ORDER BY indexname"),
 triggers:await rows(db,"SELECT tgname FROM pg_trigger WHERE tgrelid='group_payment_charges'::regclass AND NOT tgisinternal ORDER BY tgname"),
});
// Charge rows in every state production can hold after 018 (FKs are not the subject here: seeded as replica).
async function seed(db:PGlite){
 await db.exec("SET session_replication_role=replica");
 let n=0;
 const add=async(status:string,sync:string,extra:{order?:boolean;tx?:boolean;cancel?:string|null}={})=>{
  const id=randomUUID();n++;
  await db.query(`INSERT INTO group_payment_charges(id,external_uniq_tran_id,group_id,member_id,reservation_id,amount_agorot,status,attempts,cardcom_transaction_id,shopify_order_id,shopify_payment_state,shopify_synced_at,completed_at,shopify_cancel_state,inventory_released_at,failure_code)
   VALUES($1::uuid,'G'||substr(replace($1::text,'-',''),1,24),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
   [id,randomUUID(),randomUUID(),randomUUID(),11240+n,status,status==='PENDING'?0:1,extra.tx?5000+n:null,extra.order===false?null:'gid://shopify/Order/'+(9000+n),sync,sync==='SYNCED'?new Date():null,
    ['SUCCEEDED','FAILED'].includes(status)?new Date():null,extra.cancel??null,extra.cancel==='ORDER_CANCELED'?new Date():null,status==='FAILED'?'DECLINED':null]);
  return id;
 };
 const ids={
  synced:await add('SUCCEEDED','SYNCED',{tx:true}),required:await add('SUCCEEDED','SYNC_REQUIRED',{tx:true}),notStarted:await add('SUCCEEDED','NOT_STARTED',{tx:true}),
  pending:await add('PENDING','NOT_STARTED',{order:false}),created:await add('ORDER_CREATED','NOT_STARTED'),unknown:await add('UNKNOWN','NOT_STARTED'),
  failed:await add('FAILED','NOT_STARTED',{cancel:'ORDER_CANCELED'}),
 };
 await db.exec("SET session_replication_role=origin");
 return ids;
}

test('Migration 024 on a production-shaped 001-018 database',{timeout:300000},async t=>{
 const db=await through('018_order_lifecycle.sql');
 const ids=await seed(db);
 const before=await fingerprint(db);
 assert.equal((await rows(db,"SELECT count(*)::int AS n FROM pg_constraint WHERE conname='group_payment_charges_shopify_payment_state_check'"))[0].n,1,'008 inline check has the expected name');
 await t.test('applied by the start-up runner: registered once, no existing value changed, defaults on every row',async()=>{
  await migrate(wrap(db));
  const all=await files();
  assert.deepEqual((await rows(db,'SELECT max(name) AS last,count(*)::int AS n FROM schema_migrations'))[0],{last:all.at(-1),n:all.length});
  assert.equal(await fingerprint(db),before,'no existing row or value changed');
  assert.deepEqual((await rows(db,`SELECT count(*)::int AS n FROM group_payment_charges WHERE shopify_sync_intent_open OR shopify_sync_attempts<>0 OR shopify_sync_claim_id IS NOT NULL
   OR shopify_sync_intent_id IS NOT NULL OR shopify_sync_review_code IS NOT NULL OR shopify_sync_outcome IS NOT NULL`))[0].n,0);
 });
 await t.test('existing rows stay usable: SYNC_REQUIRED / NOT_STARTED rows can be claimed, SYNCED is final',async()=>{
  for(const id of [ids.required,ids.notStarted])
   assert.equal((await rows(db,"UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1 AND shopify_payment_state IN ('NOT_STARTED','SYNC_REQUIRED') RETURNING id",[id])).length,1);
  await assert.rejects(db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED' WHERE id=$1",[ids.synced]),/SYNCED is final/);
  await assert.rejects(db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1",[ids.pending]),'only charged rows are synchronized');
  // Other stages are not affected by the trigger.
  await db.query("UPDATE group_payment_charges SET status='SUCCEEDED',cardcom_transaction_id=777,completed_at=NOW() WHERE id=$1",[ids.unknown]);
  await db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL,shopify_sync_outcome='LEASE_EXPIRED' WHERE id IN ($1,$2)",[ids.required,ids.notStarted]);
 });
 await t.test('the 024 file again (as a re-run would): no error, nothing changes',async()=>{
  const s0=await schema(db);
  await db.exec('BEGIN;'+await readFile(new URL('024_payment_sync_claims.sql',MIG),'utf8')+';COMMIT;');
  assert.deepEqual(await schema(db),s0);
  await migrate(wrap(db));
  assert.equal((await rows(db,'SELECT count(*)::int AS n FROM schema_migrations'))[0].n,(await files()).length);
 });
 await t.test('same schema as a fresh 001-024 database',async()=>{
  const fresh=new PGlite(await mkdtemp(join(tmpdir(),'m024-fresh-')));
  await migrate(wrap(fresh));
  assert.deepEqual(await schema(fresh),await schema(db));
  const states=(await schema(fresh)).checks.find((c:any)=>c.conname==='group_payment_charges_shopify_payment_state_check').d;
  for(const v of ['NOT_STARTED','SYNC_REQUIRED','SYNCING','SYNC_UNKNOWN','SYNC_REVIEW','SYNCED'])assert.ok(states.includes("'"+v+"'"),v);
  assert.equal((await rows(fresh,"SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='group_payment_charges'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%SYNC_REQUIRED%'"))[0].n,1,'one state check');
  await fresh.close();
 });
 await db.close();
});

test('Migration 024 rules: NULLs never let a write through; order frozen; unresolved rows cannot be deleted',{timeout:120000},async()=>{
 const db=await through('018_order_lifecycle.sql');
 const ids=await seed(db);
 await migrate(wrap(db));
 const claim=(await rows(db,"UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1 RETURNING shopify_sync_claim_id",[ids.required]))[0].shopify_sync_claim_id;
 await db.query("UPDATE group_payment_charges SET shopify_sync_intent_open=true,shopify_sync_intent_id=$2,shopify_sync_intent_at=NOW(),shopify_sync_attempts=1 WHERE id=$1",[ids.required,claim]);
 // The closing write of a refusal, but with a NULL outcome: refused (a NULL must not count as allowed).
 await assert.rejects(db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL,shopify_sync_intent_open=false,shopify_sync_outcome=NULL WHERE id=$1",[ids.required]),/closes only/);
 await assert.rejects(db.query("UPDATE group_payment_charges SET shopify_order_id='gid://shopify/Order/123456' WHERE id=$1",[ids.required]),/frozen/);
 await assert.rejects(db.query("UPDATE group_payment_charges SET cardcom_transaction_id=1 WHERE id=$1",[ids.required]),/frozen/);
 await assert.rejects(db.query('DELETE FROM group_payment_charges WHERE id=$1',[ids.required]),/cannot be deleted/);
 // The refusal close with its code still works; resolved rows can be deleted as before.
 await db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL,shopify_sync_intent_open=false,shopify_sync_outcome='REFUSED:REFUSED' WHERE id=$1",[ids.required]);
 await db.query('DELETE FROM group_payment_charges WHERE id=$1',[ids.pending]);
 await db.close();
});

test('Migration 024 fails as a whole when the 008 state check is not the expected one',{timeout:120000},async()=>{
 const db=await through('018_order_lifecycle.sql');
 // A differently named copy of the old 3-value check (e.g. a hand-made change): 024 must refuse, not hide it.
 await db.exec("ALTER TABLE group_payment_charges ADD CONSTRAINT legacy_payment_state CHECK(shopify_payment_state IN ('NOT_STARTED','SYNCED','SYNC_REQUIRED'))");
 const s0=await schema(db);
 await assert.rejects(migrate(wrap(db)),/024: an unexpected check constraint/);
 assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='024_payment_sync_claims.sql'"))[0].n,0);
 assert.deepEqual(await schema(db),s0,'nothing applied');
 await db.close();
});

test('Manual rollback of 024 (ops/rollback-024-payment-sync-claims.sql)',{timeout:300000},async t=>{
 const db=await through('018_order_lifecycle.sql');
 const ids=await seed(db);
 const old=await schema(db);
 await migrate(wrap(db));
 const script=await readFile(new URL('../ops/rollback-024-payment-sync-claims.sql',import.meta.url),'utf8');
 const rollback=async()=>{try{await db.exec(script);}catch(e){await db.exec('ROLLBACK').catch(()=>{});throw e;}};
 for(const [state,setup] of [
  ['SYNCING',["UPDATE group_payment_charges SET shopify_payment_state='SYNCING',shopify_sync_claim_id=gen_random_uuid(),shopify_sync_claimed_at=NOW() WHERE id=$1"]],
  ['SYNC_UNKNOWN',["UPDATE group_payment_charges SET shopify_sync_intent_open=true,shopify_sync_intent_id=shopify_sync_claim_id,shopify_sync_intent_at=NOW(),shopify_sync_attempts=1 WHERE id=$1",
   "UPDATE group_payment_charges SET shopify_payment_state='SYNC_UNKNOWN',shopify_sync_claim_id=NULL,shopify_sync_claimed_at=NULL WHERE id=$1"]],
  ['SYNC_REVIEW',["UPDATE group_payment_charges SET shopify_payment_state='SYNC_REVIEW',shopify_sync_review_code='PAYMENT_NOT_FOUND' WHERE id=$1"]],
 ] as const){
  await t.test('refused while a row is '+state+'; nothing changes',async()=>{
   for(const sql of setup)await db.query(sql,[ids.required]);
   const s=await schema(db),data=await fingerprint(db);
   await assert.rejects(rollback,/rollback refused/);
   assert.deepEqual(await schema(db),s);assert.equal(await fingerprint(db),data);
   assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='024_payment_sync_claims.sql'"))[0].n,1);
  });
 }
 await t.test('on resolved rows: restores the 018 rules exactly, keeps every value and the attempt history; 024 then applies again',async()=>{
  await db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNCED',shopify_sync_review_code=NULL,shopify_sync_intent_open=false,shopify_synced_at=NOW() WHERE id=$1",[ids.required]);
  const data=await fingerprint(db);
  await rollback();
  const now=await schema(db);
  assert.deepEqual({checks:now.checks,indexes:now.indexes,triggers:now.triggers},{checks:old.checks,indexes:old.indexes,triggers:old.triggers},'018 rules restored');
  assert.deepEqual(now.columns.filter((c:any)=>!c.column_name.startsWith('shopify_sync_')),old.columns,'018 columns unchanged; only the 024 history columns remain');
  assert.equal((await rows(db,'SELECT shopify_sync_attempts AS n FROM group_payment_charges WHERE id=$1',[ids.required]))[0].n,1,'attempt history kept');
  assert.equal(await fingerprint(db),data);
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='024_payment_sync_claims.sql'"))[0].n,0);
  // The release before 024 works on it again.
  await db.query("UPDATE group_payment_charges SET shopify_payment_state='SYNC_REQUIRED',updated_at=NOW() WHERE id=$1 AND status='SUCCEEDED' AND shopify_payment_state<>'SYNCED'",[ids.notStarted]);
  await migrate(wrap(db));
  assert.equal((await rows(db,"SELECT count(*)::int AS n FROM schema_migrations WHERE name='024_payment_sync_claims.sql'"))[0].n,1,'024 re-applied');
  const fresh=new PGlite(await mkdtemp(join(tmpdir(),'m024-again-')));await migrate(wrap(fresh));
  assert.deepEqual(await schema(db),await schema(fresh),'same schema as a fresh database after re-applying');await fresh.close();
 });
 await db.close();
});
