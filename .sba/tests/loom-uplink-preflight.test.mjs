// Synthetic observations of public fingerprints. No daemon, checkout, accounts or network required.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';

const moduleUrl=new URL('./loom-uplink-preflight.mjs',import.meta.url).href;
const baseline={pins:{
  version:'0.2.2',checkoutHead:'d76c71fb7ba47ca5f53155550a26e864933282f3',
  artifactSha256:'dd04e9fc87fc5e0179eeb0e34a4ac5705c22bd38f423f66e981c4c761c29de29',
  contractSha256:'f35e704c7e0a4c3e70572ec7cb0e6fabf42cfe405b6ad3c92994d2aaa0f8b013',
  oauthSha256:'2492f18a25fb2871bb412e4ac9b48f98fd407aec83df1c05eba684362b1a2d65',
  transportSha256:'4b8b83797914ff1c44465c69799c087c0a70f4a2c6ef179de6c114f40533ec8f',
},required:['loom.enrollment.v1','loom.catalog.publish.v1','loom.catalog.receipt.v1','/v1/loom/enroll','/api/loom/v1/bindings']};
function check(observation,expected) {
  const child=spawnSync(process.execPath,['--input-type=module','-e',
    `import {runPreflight} from ${JSON.stringify(moduleUrl)};
     process.exitCode=runPreflight(()=>JSON.parse(process.argv[1]));`,JSON.stringify(observation)],
  {encoding:'utf8',windowsHide:true,timeout:10000});
  assert.ifError(child.error);assert.equal(child.status,expected,child.stderr);
  if(expected===2) assert.equal(JSON.parse(child.stdout).status,'blocked');
  else {assert.match(child.stderr,/^UNVERIFIED:/);assert.equal(child.stdout,'');}
}
test('exact reviewed evidence is a known blocker (process exit 2), never a handshake',()=>check(baseline,2));
for(const field of Object.keys(baseline.pins)) test(`changed ${field} requires review (process exit 1)`,()=>{
  const changed=structuredClone(baseline);
  changed.pins[field]=field==='version'?'0.2.3':'0'.repeat(baseline.pins[field].length);
  check(changed,1);
});
test('partial, unreadable or changed wire evidence never inherits the known blocker',()=>{
  check({pins:{},required:baseline.required},1);check(null,1);
  check({...baseline,required:baseline.required.slice(1)},1);
});
