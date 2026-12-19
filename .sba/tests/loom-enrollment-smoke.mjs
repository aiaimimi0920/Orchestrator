import assert from 'node:assert/strict';
import {localFixture,LocalUser} from './account-fixture.mjs';
import {checkLoomEnrollment} from './loom-enrollment-worker.mjs';

// Requires the repository's existing compiled Worker; does not rebuild it.
const fixture=await localFixture(4898);
try {
  const a=new LocalUser(fixture.origin),b=new LocalUser(fixture.origin),anon=new LocalUser(fixture.origin);
  await a.login('A');await b.login('B');
  const ok=async(res,status=200)=>{assert.equal(res.status,status);return res.json();};
  await checkLoomEnrollment({fixture,a,b,anon,ok,post:body=>({method:'POST',body})});
  console.log('PASS: synthetic issuer, actual Worker/SQLite, isolated Loom registration, no node execution grants');
} finally {await fixture.close();}
