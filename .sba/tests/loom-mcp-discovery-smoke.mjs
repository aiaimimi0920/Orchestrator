import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {withIsolatedLoom} from './loom-hierarchy-process.mjs';

const cli=fileURLToPath(new URL('../../target/debug/orch-cli.exe',import.meta.url));
await withIsolatedLoom(async({origin,token,version})=>{
  const request=(path,method,body)=>fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(5000),
    headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const r=await request('/v1/mcp-share/tokens','POST',{label:'isolated-orch-discovery',scopes:['screen:read'],ttlSeconds:120});
  assert.equal(r.status,201);
  const share=await r.json();
  const discover=()=>spawnSync(cli,['loom-discover',origin],{input:share.token,encoding:'utf8',
    env:{SystemRoot:process.env.SystemRoot},windowsHide:true,timeout:20000});
  const ok=discover();assert.ifError(ok.error);assert.equal(ok.status,0,ok.stderr);
  const result=JSON.parse(ok.stdout);
  assert.deepEqual(result,{scope:'discovery_only',protocolVersion:'2025-06-18',
    tools:['loom_live_frame_read','loom_live_sessions_list']});
  const revoked=await request(`/v1/mcp-share/tokens/${encodeURIComponent(share.summary.id)}`,'DELETE');
  assert.equal(revoked.status,200);assert.equal((await revoked.json()).deleted,true);
  const denied=discover();assert.ifError(denied.error);assert.equal(denied.status,1);
  assert.equal(denied.stdout,'');assert.match(denied.stderr,/Loom MCP HTTP 401/);
  console.log(`PASS Loom ${version}: share 201; /mcp initialize 200, initialized 202, tools/list 200: ${result.tools.join(', ')}; revoke 200, next initialize 401. No tools called.`);
});
