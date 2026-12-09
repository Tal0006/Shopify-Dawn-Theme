// Disposable on-disk test databases. Every directory is created under the OS temp folder with a fixed prefix and is
// removed in three layers, so a failing or abandoned test cannot leave it behind (earlier runs leaked ~17 GB):
//  1. its owner's close() (the normal path; tempPGlite's close also removes the directory);
//  2. an after() hook of the test file's root, which runs even when tests fail: it closes engines that are still open
//     and removes their directories;
//  3. a synchronous process 'exit' fallback for anything still listed (node --test runs each file in its own process).
// A directory stays listed until it is really gone, so a removal that fails (e.g. a file briefly locked by Windows under
// load) is retried by the next layer, and a final failure is reported on stderr instead of passing silently.
// Only directories created here are ever removed, and only inside the temp folder.
import {after} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {PGlite} from '@electric-sql/pglite';

const ROOT=resolve(tmpdir());
const live=new Set<string>();
const engines=new Set<PGlite>();
const inside=(dir:string)=>resolve(dir).startsWith(ROOT+sep);

export async function tempDir(prefix:string){
 if(!/^[a-z0-9][a-z0-9-]{0,38}-$/.test(prefix))throw Error('Invalid temp prefix');
 const dir=await mkdtemp(join(ROOT,prefix));
 live.add(dir);
 return dir;
}
export async function removeTempDir(dir:string){
 if(!live.has(dir)||!inside(dir))return;
 // rm retries EBUSY/EPERM/ENOTEMPTY with a linearly growing delay (about 5.5 s in total).
 await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
 live.delete(dir);
}
const warn=(dir:string,error:unknown)=>process.stderr.write('temp-db: could not remove '+dir+' ('+String((error as any)?.code??error)+')\n');
/** An on-disk PGlite in a new temp directory; close() closes it and removes the directory (idempotent). */
export async function tempPGlite(prefix:string){
 const dir=await tempDir(prefix);
 const db=new PGlite(dir);
 engines.add(db);
 const close=db.close.bind(db);
 let closing:Promise<void>|null=null;
 db.close=()=>closing??=(async()=>{
  engines.delete(db);
  try{await close();}finally{await removeTempDir(dir);}
 })();
 return db;
}
/** How many temp directories this process still holds (for tests of this helper). */
export const liveTempDirs=()=>[...live];

after(async()=>{
 for(const db of [...engines])await db.close().catch(()=>{});
 for(const dir of [...live])await removeTempDir(dir).catch(()=>{});
});
process.once('exit',()=>{
 for(const dir of live){if(inside(dir))try{rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});}catch(error){warn(dir,error);}}
 live.clear();
});
