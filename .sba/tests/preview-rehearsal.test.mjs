// Offline rehearsal for one quiesced synthetic AccountHub + one snapshot object.
// No provider driver, runtime paths, external inputs, or SpringBok success receipt.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants,copyFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {LoomRegistry} from '../../apps/orch-cf-worker/account/loom-registry.mjs';

const root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const base=join(root,'target','preview-rehearsal');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const files=['account.sqlite','snapshot.bin'];
const shaFiles=dir=>files.map(file=>hash(readFileSync(join(dir,file))));
const source=Object.freeze({instanceId:`dc-${'1'.repeat(32)}`,taskId:`dc-${'2'.repeat(32)}`,
  sourceSha:'a'.repeat(40),applicationVersion:'0.1.0',resultDigest:'b'.repeat(64),
  accountId:'0'.repeat(32),worker:'orch-fixture-hub',bucket:'orch-fixture-snapshots',
  origin:'https://orch-fixture-hub.fixture.invalid',namespace:'synthetic-account-hub',objectId:'3'.repeat(64)});
const loomId='loom-'+'4'.repeat(64);

function materialize(src,dst,pin) {
  // Pin comes from the independent baseline, never recalculated from the copy being restored.
  assert.deepEqual(JSON.parse(readFileSync(join(src,'identity.json'))),pin.identity);
  assert.deepEqual(shaFiles(src),pin.digests);
  mkdirSync(dst); // refuse any existing destination, including the source
  for(const f of [...files,'identity.json']) copyFileSync(join(src,f),join(dst,f),constants.COPYFILE_EXCL);
  assert.deepEqual(shaFiles(dst),pin.digests);
  assert.deepEqual(JSON.parse(readFileSync(join(dst,'identity.json'))),pin.identity);
}

function migrate(db,afterStatement=()=>{}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    new LoomRegistry({sql:{exec(sql){db.exec(sql);afterStatement(sql);}}}).schema();
    db.exec('COMMIT');
  } catch(err){db.exec('ROLLBACK');throw err;}
}

// Selected explicitly by the private child process; no externally supplied DB path.
if(process.argv[2]==='--interrupt-preview') {
  const dir=realpathSync(process.cwd());
  assert.ok(realpathSync(base).startsWith(root+sep));
  assert.ok(dir.startsWith(realpathSync(base)+sep)&&dir.endsWith(sep+'interrupted'));
  const db=new DatabaseSync(join(dir,files[0]));
  migrate(db,sql=>{if(sql.includes('CREATE TABLE IF NOT EXISTS orch_loom_catalog_access')) process.exit(73);});
  throw Error('interruption point was not reached');
} else test('pinned offline copy, interrupted DDL, independent restore and real registry migration',()=>{
  mkdirSync(base,{recursive:true});assert.ok(realpathSync(base).startsWith(root+sep));
  const run=mkdtempSync(join(base,'run-'));
  try {
    const original=join(run,'original'),backup=join(run,'backup'),interrupted=join(run,'interrupted');
    const restored=join(run,'restored');
    mkdirSync(original);
    const originalDb=new DatabaseSync(join(original,files[0]));
    try {
      originalDb.exec(`CREATE TABLE orch_loom_registry (loom_id TEXT PRIMARY KEY,label TEXT NOT NULL,
        binding_version INTEGER NOT NULL,enrollment_generation INTEGER NOT NULL,last_enrolled_at INTEGER NOT NULL)`);
      originalDb.prepare('INSERT INTO orch_loom_registry VALUES(?,?,?,?,?)').run(loomId,'fixture',1,2,12345);
    } finally {originalDb.close();}
    writeFileSync(join(original,files[1]),Buffer.from([0,255,42,0,13,10]));
    writeFileSync(join(original,'identity.json'),JSON.stringify(source));
    const pin={identity:source,digests:shaFiles(original)};
    materialize(original,backup,pin);
    // A stopped copy with no object data is not a usable backup even with the right identity.
    const partial=join(run,'partial');
    mkdirSync(partial);
    for(const f of ['identity.json',files[0]]) copyFileSync(join(backup,f),join(partial,f));
    assert.throws(()=>materialize(partial,restored,pin),{code:'ENOENT'});
    for(const field of Object.keys(source)) assert.throws(()=>materialize(backup,restored,
      {...pin,identity:{...source,[field]:'other'}}),assert.AssertionError);
    assert.throws(()=>materialize(backup,original,pin),{code:'EEXIST'});
    materialize(backup,interrupted,pin);
    const result=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--interrupt-preview'],
      {cwd:interrupted,timeout:10000,windowsHide:true});
    assert.equal(result.status,73);
    const recovered=new DatabaseSync(join(interrupted,files[0]));
    try {
      assert.equal(recovered.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.deepEqual(recovered.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r=>r.name),['orch_loom_registry']);
      assert.equal(recovered.prepare('SELECT enrollment_generation FROM orch_loom_registry').get().enrollment_generation,2);
    } finally {recovered.close();}
    materialize(backup,restored,pin);
    const copy=new DatabaseSync(join(restored,files[0]));
    try {
      migrate(copy);
      assert.equal(copy.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name LIKE 'orch_loom_%'").get().n,4);
      assert.deepEqual({...copy.prepare('SELECT * FROM orch_loom_registry').get()},
        {loom_id:loomId,label:'fixture',binding_version:1,enrollment_generation:2,last_enrolled_at:12345});
      assert.equal(copy.prepare('SELECT count(*) AS n FROM orch_loom_catalog_access').get().n,0);
      assert.equal(copy.prepare('SELECT count(*) AS n FROM orch_loom_receipt').get().n,0);
    } finally {copy.close();}
    const rollback=join(run,'rollback');
    materialize(backup,rollback,pin);
    const oldReader=new DatabaseSync(join(rollback,files[0]),{readOnly:true});
    try {
      assert.equal(oldReader.prepare('SELECT label FROM orch_loom_registry WHERE loom_id=?').get(loomId).label,'fixture');
      assert.equal(oldReader.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='orch_loom_receipt'").get().n,0);
      assert.deepEqual(readFileSync(join(rollback,files[1])),Buffer.from([0,255,42,0,13,10]));
    } finally {oldReader.close();}
    assert.deepEqual(shaFiles(original),pin.digests);assert.deepEqual(shaFiles(backup),pin.digests);
    writeFileSync(join(backup,files[1]),'damaged');
    assert.throws(()=>materialize(backup,join(run,'invalid'),pin),assert.AssertionError);
  } finally {
    assert.ok(realpathSync(run).startsWith(realpathSync(base)+sep));rmSync(run,{recursive:true});
  }
});
