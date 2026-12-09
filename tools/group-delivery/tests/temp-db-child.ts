// Child process for tests/temp-db.test.ts (not a test file itself). It opens an on-disk PGlite and a plain temp
// directory, prints their paths, then ends badly on purpose: TEMP_DB_MODE=fail fails a test without closing anything;
// TEMP_DB_MODE=exit leaves the process with process.exit(1) while the database is still open (no after() hooks run).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {tempPGlite,tempDir,liveTempDirs} from './temp-db.js';

test('temp-db child',async()=>{
 const db=await tempPGlite('gd-tempdb-child-');
 await db.exec('CREATE TABLE t(x int); INSERT INTO t VALUES(1);');
 await tempDir('gd-tempdir-child-');
 console.log('TEMPDIRS:'+JSON.stringify(liveTempDirs()));
 if(process.env.TEMP_DB_MODE==='exit')process.exit(1);
 assert.equal(1,2,'a failing test that never reaches its cleanup');
});
