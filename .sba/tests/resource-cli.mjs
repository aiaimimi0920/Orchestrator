// Invoked only by the temporary loopback preview after its execution node stops.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';

export async function checkResources({root,origin,token,directory}) {
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const bin=join(root,'target','debug',process.platform==='win32'?'orch-cli.exe':'orch-cli');
  const env={...process.env,ORCH_HUB_URL:origin,ORCH_ADMIN_TOKEN:token,NO_PROXY:'127.0.0.1'};
  delete env.ORCH_MCP_URL;delete env.ORCH_MCP_TOKEN;
  const cli=async(...args)=>JSON.parse((await promisify(execFile)(bin,args,
    {cwd:directory,env,windowsHide:true,timeout:15000})).stdout);
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const issued=await cli('mcp-token-create','本地只读');
  assert.deepEqual(issued.scopes,['tasks_read']);
  assert.ok(issued.mcp_token.startsWith('orch_mcp_client2_'));
  const clients=await cli('mcp-token-list');
  assert.ok(!JSON.stringify(clients).includes('orch_mcp_'));
  assert.ok(clients.some(c=>c.token_id===issued.token_id && c.label===issued.label));
  for(const revoked of [true,false])
    assert.deepEqual(await cli('mcp-token-revoke',issued.token_id),{token_id:issued.token_id,revoked});
  assert.ok(!(await cli('mcp-token-list')).some(c=>c.token_id===issued.token_id));
  console.log('PASS: MCP CLI read-only default, metadata-only inventory and idempotent revocation');
  const id='本地/%?测试';
  const registered=await fetch(origin+'/v1/accounts',{method:'POST',headers,
    body:JSON.stringify({account_id:id,label:'local',provider:'generic_o_auth',scopes:['read'],
      quota_limit:1,priority:5,secret_payload:'local-fixture-only'})});
  assert.equal(registered.status,201);
  const revision=(await registered.json()).credential_revision;
  const cooled=await cli('cooldown',id,'120');
  assert.equal(cooled.credential_revision,revision);
  assert.ok(cooled.cooldown_until_ms>0);
  const removed=await cli('account-remove',id);
  assert.deepEqual(removed,{operation:'remove',account_id:id,credential_revision:revision,removed:true});
  await assert.rejects(cli('account-remove',id),e=>e.code===1 && e.stderr.includes('nothing changed'));
  const src=join(directory,'cli-source'),dest=join(directory,'cli-dest'),project='离线 项目+1';
  mkdirSync(src); mkdirSync(dest);
  writeFileSync(join(src,'sample.txt'),'独立工作区','utf8');
  const stored=await cli('snapshot-push',project,src);
  assert.equal(stored.object_key,'snapshots/'+project+'/latest.bundle.json');
  const restored=await cli('snapshot-pull',project,dest);
  assert.equal(restored.files_written,1);
  assert.equal(readFileSync(join(dest,'sample.txt'),'utf8'),'独立工作区');
  writeFileSync(join(dest,'draft.txt'),'未提交','utf8');
  await assert.rejects(cli('snapshot-pull',project,dest),e=>e.code===1 && e.stderr.includes('empty destination'));
  assert.equal(readFileSync(join(dest,'draft.txt'),'utf8'),'未提交');
  console.log('PASS: CLI conditional cooldown/removal, Unicode snapshot push/pull and nonempty destination refusal');
}
