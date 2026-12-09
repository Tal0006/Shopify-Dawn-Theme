// The temp-db helper removes disposable test databases even when a test fails or the process exits early.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {tempPGlite,tempDir,removeTempDir,liveTempDirs} from './temp-db.js';

const child=fileURLToPath(new URL('./temp-db-child.ts',import.meta.url));
const runChild=(mode:'fail'|'exit')=>{
 // Without NODE_TEST_CONTEXT the child reports as a standalone process (plain text), not to this runner.
 const {NODE_TEST_CONTEXT:_,...env}=process.env;
 const r=spawnSync(process.execPath,['--import','tsx',child],{env:{...env,TEMP_DB_MODE:mode},encoding:'utf8',timeout:120000});
 const found=/TEMPDIRS:(\[[^\]]*\])/.exec(r.stdout);
 assert.ok(found,'the child printed its directories');
 return {status:r.status,dirs:JSON.parse(found![1]) as string[]};
};

test('close() removes the database directory; a second close is a no-op',async()=>{
 const db=await tempPGlite('gd-tempdb-');
 const [dir]=liveTempDirs();
 await db.exec('CREATE TABLE t(x int)');
 assert.ok(existsSync(dir));
 await db.close();await db.close();
 assert.equal(existsSync(dir),false);
 assert.deepEqual(liveTempDirs(),[]);
});

test('only its own directories, with a safe prefix, are ever removed',async()=>{
 await assert.rejects(tempDir('../escape-'),/Invalid temp prefix/);
 await assert.rejects(tempDir('UPPER-'),/Invalid temp prefix/);
 await assert.rejects(tempDir('no-dash'),/Invalid temp prefix/);
 const foreign=fileURLToPath(new URL('.',import.meta.url));
 await removeTempDir(foreign);
 assert.ok(existsSync(foreign),'a directory it did not create is left alone');
});

test('a failing test that never closes its database leaves nothing behind',{timeout:150000},()=>{
 const {status,dirs}=runChild('fail');
 assert.notEqual(status,0,'the child test failed');
 assert.equal(dirs.length,2);
 for(const dir of dirs)assert.equal(existsSync(dir),false,'removed: '+dir);
});

test('process.exit with the database still open leaves nothing behind',{timeout:150000},()=>{
 const {status,dirs}=runChild('exit');
 assert.equal(status,1);
 assert.equal(dirs.length,2);
 for(const dir of dirs)assert.equal(existsSync(dir),false,'removed: '+dir);
});
