// Receiver crash boundary, not a daemon signer or a cloud restore procedure.
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {join,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {LoomRegistry,normalizeLoomCatalog} from '../../apps/orch-cf-worker/account/loom-registry.mjs';
import {receiveCatalog,receiveReceiptQuery} from '../../apps/orch-cf-worker/account/catalog-sync.mjs';
import {enrollmentFixture} from './loom-enrollment-fixture.mjs';

const script=fileURLToPath(import.meta.url),root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const base=join(root,'target','receipt-commit-interruption'),origin='http://127.0.0.1:4980',workspace='1'.repeat(64);
const request=(id,op,body)=>new Request(`${origin}/w/${workspace}/v1/looms/${id}/${op}`,
  {method:op==='publish'?'PUT':'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function registry(db,interrupt) {
  return new LoomRegistry({
    sql:{exec(sql,...args){const rows=db.prepare(sql).all(...args);return {toArray:()=>rows};}},
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const value=fn();
        if(interrupt==='before') process.exit(71);
        db.exec('COMMIT');
        if(interrupt==='after') process.exit(72);
        return value;
      } catch(e){db.exec('ROLLBACK');throw e;}
    },
  });
}

if(process.argv[2]==='--writer') {
  const dir=realpathSync('.');
  assert.ok(realpathSync(base).startsWith(root+sep) && dir.startsWith(realpathSync(base)+sep));
  const {id,envelope,phase}=JSON.parse(readFileSync(0,'utf8'));
  assert.ok(['before','after'].includes(phase));
  const db=new DatabaseSync(join(dir,'fixture.sqlite'),{readOnly:false});
  const res=await receiveCatalog(request(id,'publish',envelope),registry(db,phase),workspace,id);
  throw Error(`expected receiver interruption before returning ACK, got ${res.status}`);
} else test('signed receipt distinguishes receiver death immediately before vs after SQLite commit',async()=>{
  mkdirSync(base,{recursive:true});assert.ok(realpathSync(base).startsWith(root+sep));
  const sample=JSON.parse(readFileSync(new URL('./fixtures/loom-naccount-v1.json',import.meta.url))).domainCatalog.sampleHierarchyV3;
  for(const phase of ['before','after']) {
    const dir=mkdtempSync(join(base,'run-')),file=join(dir,'fixture.sqlite');
    try {
      const fixture=enrollmentFixture(origin);fixture.issue('A');
      const key=fixture.installationSigner('A').publicKey;
      const id='loom-'+createHash('sha256').update(Buffer.from(key,'base64')).digest('hex');
      const now=Date.now();
      const catalog=normalizeLoomCatalog(id,{...sample,catalogRevision:1,publishedAtMs:now});
      const envelope=fixture.publish('A',workspace,id,1,catalog),query=fixture.receipt('A',workspace,id,1,catalog);
      const seed=new DatabaseSync(file);
      try {
        const r=registry(seed);
        assert.equal(r.enroll({loomId:id,label:'fixture',bindingVersion:1,enrollmentGeneration:1,lastEnrolledAt:now}).status,200);
        assert.equal(r.setAccess(id,1,true).status,200);
      } finally {seed.close();}
      const child=spawnSync(process.execPath,[script,'--writer'],{cwd:dir,windowsHide:true,timeout:10000,
        input:JSON.stringify({id,envelope,phase}),encoding:'utf8'});
      assert.equal(child.status,phase==='before'?71:72,child.stderr);
      assert.equal(child.stdout,''); // no ACK in either case
      const recovered=new DatabaseSync(file);
      try {
        recovered.exec('PRAGMA query_only=ON');
        assert.equal(recovered.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        const r=registry(recovered);
        for(const live of [null,'1:2','1:1']) {
          const req=request(id,'receipt',query);
          if(live) req.headers.set('X-Orch-Live-Binding',live);
          const checked=await receiveReceiptQuery(req,r,workspace,id,true);
          assert.equal(checked.status,live!=='1:1'?409:phase==='before'?404:200);
        }
        const ack=await receiveReceiptQuery(request(id,'receipt',query),r,workspace,id);
        assert.equal(ack.status,phase==='before'?404:200);
        if(phase==='after') assert.deepEqual(await ack.json(),{recorded:true,catalogRevision:1});
        const other=fixture.receipt('A',workspace,id,1,{...catalog,publishedAtMs:now+1});
        assert.equal((await receiveReceiptQuery(request(id,'receipt',other),r,workspace,id)).status,404);
        for(const table of ['orch_loom_catalog','orch_loom_receipt'])
          assert.equal(recovered.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,phase==='before'?0:1);
      } finally {recovered.close();}
    } finally {
      assert.ok(realpathSync(dir).startsWith(realpathSync(base)+sep));rmSync(dir,{recursive:true});
    }
  }
});
