// Read-only compatibility probe for the reviewed 0.2.2 artifact. Never starts a
// daemon, discovers an instance, signs a payload, or performs an HTTP request.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';

const loom=fileURLToPath(new URL('../../../Loom/',import.meta.url));
const read=path=>readFileSync(join(loom,path));
const reviewed={
  version:'0.2.2',checkoutHead:'d76c71fb7ba47ca5f53155550a26e864933282f3',
  artifactSha256:'dd04e9fc87fc5e0179eeb0e34a4ac5705c22bd38f423f66e981c4c761c29de29',
  contractSha256:'f35e704c7e0a4c3e70572ec7cb0e6fabf42cfe405b6ad3c92994d2aaa0f8b013',
  oauthSha256:'2492f18a25fb2871bb412e4ac9b48f98fd407aec83df1c05eba684362b1a2d65',
  transportSha256:'4b8b83797914ff1c44465c69799c087c0a70f4a2c6ef179de6c114f40533ec8f',
};
const sha256=input=>createHash('sha256').update(input).digest('hex');
const roots=[':(glob)apps/daemon/src/**/*.rs',':(glob)crates/*/src/**/*.rs'];
function git(args) {
  const r=spawnSync('git',['--no-optional-locks','-C',loom,...args],{encoding:'utf8',windowsHide:true});
  if(r.error) throw r.error;
  return r;
}
function sourceContains(strings) {
  const r=git(['grep','--untracked','-q','-F',...strings.flatMap(s=>['-e',s]),'--',...roots]);
  assert.ok(r.status===0||r.status===1,'cannot inspect Loom source');
  return r.status===0;
}

function collect() {
  const exe=read('target/debug/loom-daemon.exe');
  const workspace=read('Cargo.toml').toString('utf8').match(/^\[workspace\.package\]\s*\r?\n([^\[]*)/m)?.[1];
  const version=workspace?.match(/^version\s*=\s*"([^"]+)"\s*$/m)?.[1];
  assert.match(read('apps/daemon/Cargo.toml').toString('utf8'),/^\[package\]\s*\r?\n[^\[]*?^version\.workspace = true\s*$/m);
  const fixture=JSON.parse(readFileSync(new URL('./fixtures/loom-naccount-v1.json',import.meta.url)));
  const pub=fixture.domainCatalog.loopbackPublication;
  const mod=read('apps/daemon/src/naccount/mod.rs').toString('utf8');
  const transport=read('apps/daemon/src/naccount/transport.rs').toString('utf8');
  const scopes=mod.match(/\("scope",\s*"([^"]+)"\)/g);
  assert.deepEqual(scopes,['("scope", "openid profile offline_access")'],'review OAuth scope construction');
  assert.equal(fixture.enrollment.requiredBindScope,'loom.bind');
  assert.match(mod,/const ISSUER: &str = "https:\/\/[^"]+";/);
  assert.match(transport,/allow_http_loopback:\s*false/);
  for(const marker of ['/v1/devices/hierarchy','host_to_apps','/oauth2/v1/token']) {
    assert.ok(exe.includes(marker)&&sourceContains([marker]),`missing positive control: ${marker}`);
  }
  const required=[fixture.enrollment.protocol,pub.purpose,pub.receipt.purpose,'/v1/loom/enroll','/api/loom/v1/bindings'];
  for(const marker of required) {
    assert.ok(!exe.includes(marker)&&!sourceContains([marker]),`producer evidence changed: review ${marker}`);
  }
  const head=git(['rev-parse','HEAD']);
  assert.equal(head.status,0);
  return {pins:{version,checkoutHead:head.stdout.trim(),artifactSha256:sha256(exe),
    contractSha256:sha256(JSON.stringify(fixture)),oauthSha256:sha256(mod.replaceAll('\r\n','\n')),
    transportSha256:sha256(transport.replaceAll('\r\n','\n'))},required};
}

// CLI has no input overrides. Tests inject a read-only observation, not a new baseline.
export function runPreflight(observe=collect) {
  try {
    const {pins,required}=observe();
    assert.deepEqual(Object.keys(pins).sort(),Object.keys(reviewed).sort(),'review observation schema');
    for(const [key,value] of Object.entries(reviewed))
      assert.equal(pins[key],value,`review changed or missing ${key}`);
    assert.deepEqual(required,['loom.enrollment.v1','loom.catalog.publish.v1','loom.catalog.receipt.v1',
      '/v1/loom/enroll','/api/loom/v1/bindings'],'review producer wire evidence');
    console.log(JSON.stringify({status:'blocked',...pins,
    positiveControl:'schema 3 hierarchy and OAuth transport literals present',
    requestedScopes:['openid','profile','offline_access'],missingBindScope:'loom.bind',
    localHttpIssuerAllowed:false,missingWireLiterals:required,daemonStarted:false,workerWriteAttempted:false},null,2));
    return 2;
  } catch(err) {
    console.error('UNVERIFIED:',err.message);
    return 1;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv.length===2) process.exitCode=runPreflight();
  else {console.error('UNVERIFIED: input overrides are not supported');process.exitCode=1;}
}
