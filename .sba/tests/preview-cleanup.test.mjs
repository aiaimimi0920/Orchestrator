import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createProductionOps} from '../deployer.mjs';
import {cleanupPreview} from '../preview-cleanup.mjs';
import {trustedSource} from '../worker-package.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const accountId='e'.repeat(32);
const worker='orch-test-123456789abc-hub',bucket='orch-test-123456789abc-snapshots';
const rows=['worker','domain','r2'].map((kind,i)=>({
  accountId,kind,remoteId:[worker,'https://fixture.invalid',bucket][i],key:kind,
}));
const workerCalls=['DELETE /workers/scripts/'+worker,'GET /workers/scripts'];
const allCalls=[...workerCalls,'DELETE /r2/buckets/'+bucket,'GET /r2/buckets?per_page=1000&name_contains='+bucket];
async function run(status,workers,buckets) {
  const calls=[];
  const ops=createProductionOps({repoRoot:root,env:{},transport:async(url,options)=>{
    const prefix='https://api.cloudflare.com/client/v4/accounts/'+accountId;
    assert.ok(url.startsWith(prefix));
    assert.equal(options.headers.Authorization,'Bearer synthetic');
    calls.push(options.method+' '+url.slice(prefix.length));
    if(options.method==='DELETE') return new Response(null,{status});
    const inventory=url.includes('/r2/')?buckets:workers;
    if(inventory==='lost') throw Error('offline');
    if(inventory===404) return new Response(null,{status:404});
    return Response.json(inventory);
  }});
  const result=await cleanupPreview(rows,ops,'synthetic');
  return {calls,statuses:result.map(r=>r.status)};
}

test('missing, incomplete or contradictory Worker readback never authorizes R2 deletion',async()=>{
  const empty={success:true,result:[]};
  for(const status of [204,404]) {
    for(const workers of ['lost',404,{...empty,result:[{id:worker}]},{...empty,result:[{}]},
      {...empty,errors:[{code:1000}]},{...empty,result_info:{total_count:1}},
      {...empty,result_info:{page:2}},{...empty,result_info:{cursor:'more'}}]) {
      assert.deepEqual(await run(status,workers),{calls:workerCalls,statuses:['unknown','unknown','unknown']});
    }
  }
  assert.deepEqual(await run(502),{calls:workerCalls.slice(0,1),statuses:['unknown','unknown','unknown']});
});

test('R2 must be absent in a complete name-filtered listing; no repeated deletes',async()=>{
  const workers={success:true,result:[{id:'other'}]};
  const empty={success:true,result:{buckets:[]}};
  for(const buckets of ['lost',404,{...empty,result:{buckets:[{name:bucket}]}},
    {...empty,result_info:{cursor:'more'}},{...empty,result:{buckets:[{}]}}]) {
    assert.deepEqual(await run(200,workers,buckets),{calls:allCalls,statuses:['removed','removed','unknown']});
  }
  for(const [status,receipt] of [[204,'removed'],[404,'absent']]) {
    assert.deepEqual(await run(status,workers,empty),{calls:allCalls,statuses:Array(3).fill(receipt)});
  }
});

test('source verification requires a checkout root and nonempty ordinary tracked files',()=>{
  const request={repository:'owner/app',sourceSha:'c'.repeat(40)};
  const env={SBA_EXECUTE:'1'};
  let files='H tracked\0';
  const git=(command,args)=>{
    assert.equal(command,'git');
    switch(args[3]) {
      case 'rev-parse': return args[4]==='HEAD'?request.sourceSha:root;
      case 'remote': return 'https://github.com/'+request.repository+'.git';
      case 'status': return '';
      case 'ls-files': return files;
      default: throw Error('not a read-only command');
    }
  };
  assert.equal(trustedSource(root,env,request,git),true);
  assert.equal(trustedSource(join(root,'.sba'),env,request,git),false);
  for(files of ['', 'S sparse\0', 'H regular\0h assume-unchanged\0']) {
    assert.equal(trustedSource(root,env,request,git),false);
  }
});
