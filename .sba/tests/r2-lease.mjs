// Verify only the locally issued synthetic URL. Never connect to its host.
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';

function checkSignature(grant,method,workspace) {
  const url=new URL(grant.credential_value);
  assert.equal(url.origin,'https://local-fixture.r2.cloudflarestorage.com');
  assert.equal(url.pathname,'/fixture-bucket/accounts-v1/'+workspace+'/snapshots/'+encodeURIComponent('项目 A+1')+'/latest.bundle.json');
  const params=url.searchParams;
  const signature=params.get('X-Amz-Signature'),stamp=params.get('X-Amz-Date');
  assert.match(stamp,/^\d{8}T\d{6}Z$/);
  const date=stamp.slice(0,8),scope=date+'/auto/s3/aws4_request';
  assert.equal(params.get('X-Amz-Credential'),'fixture-id/'+scope);
  assert.equal(params.get('X-Amz-Expires'),'600');
  params.delete('X-Amz-Signature');
  const query=[...params].map(([k,v])=>encodeURIComponent(k)+'='+encodeURIComponent(v)).sort().join('&');
  const canonical=[method,url.pathname,query,'host:'+url.host+'\n','host','UNSIGNED-PAYLOAD'].join('\n');
  const hash=createHash('sha256').update(canonical).digest('hex');
  const sign=(key,data)=>createHmac('sha256',key).update(data).digest();
  const signing=[date,'auto','s3','aws4_request'].reduce(sign,'AWS4local-fixture-only');
  const expected=sign(signing,['AWS4-HMAC-SHA256',stamp,scope,hash].join('\n')).toString('hex');
  assert.ok(expected===signature,'synthetic signature mismatch');
}

export async function checkR2Leases({a,b,ok,post}) {
  const account={account_id:'r2-fixture',label:'fixture',provider:'cloudflare',priority:1,scopes:['*'],quota_limit:2};
  const config={account_id:'local-fixture',bucket:'fixture-bucket',access_key_id:'fixture-id',secret_access_key:'local-fixture-only'};
  const register=value=>a.call('/v1/accounts',post({...account,secret_payload:JSON.stringify(value)}));
  for(const bad of [{},{...config,bucket:'other/path'},{...config,account_id:'not/a/host'},{...config,secret_access_key:''}])
    assert.equal((await register(bad)).status,400);
  const saved=await ok(await register(config),201);
  const lease=(owner,scopes)=>owner.call('/v1/accounts/lease',post({provider:'cloudflare',ttl_secs:600,
    object_key:'snapshots/项目 A+1/latest.bundle.json',scopes}));
  for(const scopes of [[],[''],['*'],['output:read'],['snapshot:write','snapshot:read'],['readonly']])
    assert.equal((await lease(a,scopes)).status,422);
  assert.equal((await lease(b,['snapshot:read'])).status,422);
  assert.equal((await ok(await a.call('/v1/accounts')))[0].quota_used,0);
  for(const [scope,method,kind] of [['snapshot:read','GET','presigned_download_url'],['snapshot:write','PUT','presigned_upload_url']]) {
    const grant=await ok(await lease(a,[scope]));
    assert.equal(grant.credential_kind,kind);
    checkSignature(grant,method,a.account.workspace);
  }
  assert.equal((await lease(a,['snapshot:write'])).status,422);
  await ok(await a.call('/v1/account-changes',post({operation:'remove',account_id:account.account_id,
    expected_revision:saved.credential_revision})));
  console.log('PASS: scoped R2 GET/PUT, independent signature check, denied ambiguous scopes, isolated quota');
}
