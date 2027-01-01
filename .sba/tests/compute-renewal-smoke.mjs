// Loopback workerd + SQLite BrowserGrant + the real CLI protocol. No production credentials.
import assert from 'node:assert/strict';
import {localFixture,LocalUser} from './account-fixture.mjs';
import cli from '../../apps/orch-cli/compute/login.cjs';

const fixture=await localFixture(4968,{cloudNode:true});
try {
  const user=new LocalUser(fixture.origin),account=await user.login('A');
  const signal=AbortSignal.timeout(30000);
  let consent;
  const pending=cli.login(fixture.origin,({code})=>{
    assert.match(code,/^renew\.86400\./);
    consent=user.call('/auth/compute/authorize',{method:'POST',body:{code,scope:'compute',direct:false,remember_secs:86400}});
  },signal,undefined,'1d');
  const [response,auth]=await Promise.all([consent,pending]);
  assert.equal(response.status,200);
  assert.equal((await response.json()).expires,auth.refreshExpires);
  assert.equal(auth.workspace,account.workspace);
  assert.ok(auth.refreshExpires-Date.now()>86300000);
  const next=await cli.refresh(auth,signal);
  assert.equal(next.refreshCount,1);
  for(const session of [auth,next]) {
    const transport=await cli.connectCompute(session,signal);
    assert.equal(transport.direct,false);assert.equal(transport.lifecycle,undefined);
  }
  assert.equal((await user.call('/auth/logout',{method:'POST'})).status,200);
  await assert.rejects(cli.refresh(next,signal),/HTTP 401/);
  await assert.rejects(cli.connectCompute(auth,signal),/HTTP 401/);
  await assert.rejects(cli.connectCompute(next,signal),/HTTP 401/);
  console.log('PASS workerd: 30 min identity, 1 day compute, refresh, concurrent access, logout revocation');
} finally {await fixture.close();}
