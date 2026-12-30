import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {packageNode} from '../../scripts/loom-package.mjs';

export function packageFixture(root,home,rustc) {
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64');
  const directory=join(home,'orch-packages');
  const otter=process.argv.includes('--otter-test-exe') || process.argv.includes('--otter-desktop');
  const debug=join(root,'target','debug','orch-node.exe');
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  function probe(exe) {
    for(const kind of otter?['loom','otter']:['loom']) {
      let text;
      try {
        text=execFileSync(exe,[`--${kind}-probe`],{cwd:home,windowsHide:true,encoding:'utf8',
          stdio:['ignore','pipe','ignore'],timeout:15000});
      } catch {throw Error(`${kind} package probe failed`);}
      assert.ok(text.trim()===`orch.${kind}-node.v1 windows-x86_64`,`unexpected ${kind} package probe`);
    }
  }
  function publish(exe,version) {
    const signed=join(home,'signed-'+version);
    probe(exe);
    const result=execFileSync(process.execPath,[join(root,'scripts/loom-package.mjs'),exe,
      'windows-x86_64',version,signed],{cwd:home,windowsHide:true,input:privateKey.export({type:'pkcs8',format:'pem'})});
    const published=execFileSync(process.execPath,[join(root,'scripts/loom-publish.mjs'),'publish',signed,'windows-x86_64',home],{
      cwd:home,windowsHide:true,env:{SystemRoot:process.env.SystemRoot,LOOM_ORCH_PACKAGE_KEY:key}});
    const doc=JSON.parse(readFileSync(join(directory,'windows-x86_64.json'),'utf8'));
    if([result,published].some(r=>JSON.parse(r).sha256!==doc.sha256)) throw Error('package receipt mismatch');
    assert.equal(doc.sha256,digest(readFileSync(exe)));
    return {signed,doc};
  }
  const {signed,doc:manifest}=publish(debug,'1.0.0');
  const binary=readFileSync(join(directory,manifest.sha256+'.bin'));
  assert.equal(digest(binary),manifest.sha256);
  let upgrade,updated;
  // Valid signed package passes its protocol probe but exits before Welcome.
  writeFileSync(join(home,'broken.rs'),`fn main() {
    if std::env::args().nth(1).as_deref()==Some("--loom-probe") {
      println!("orch.loom-node.v1 windows-x86_64");
    } else if std::env::args().nth(1).as_deref()==Some("--otter-probe") {
      println!("orch.otter-node.v1 windows-x86_64");
    } else { std::process::exit(1); }
  }`);
  execFileSync(rustc,['broken.rs','-o','broken.exe'],{cwd:home,windowsHide:true});
  if(otter) probe(join(home,'broken.exe'));
  const broken=readFileSync(join(home,'broken.exe'));
  const unhealthy=packageNode(broken,manifest.platform,'1.0.1',privateKey);
  return {
    env:{LOOM_ORCH_PACKAGE_KEY:key},signed,initialDigest:manifest.sha256,
    unhealthyDigest:unhealthy.sha256,unhealthySize:broken.length,
    mode:'normal',requests:0,transfers:0,pairs:0,unexpected:0,
    async publishUpgrade() {
      const release=process.argv.includes('--release-upgrade');
      let exe=release?join(root,'target','release','orch-node.exe'):debug;
      if(otter && !release) {
        // A PE overlay changes the signed bytes without rebuilding or touching target/.
        assert.ok(binary.readUInt16LE(0)===0x5a4d && binary.readUInt32LE(binary.readUInt32LE(0x3c))===0x4550,
          'expected a debug PE');
        exe=join(home,'otter-upgrade.exe');
        const candidate=Buffer.concat([binary,Buffer.from('\norch.otter.fixture.1.1.0\n')]);
        writeFileSync(exe,candidate,{flag:'wx'});
        assert.equal(digest(readFileSync(exe)),digest(candidate));
      }
      const next=publish(exe,'1.1.0');
      upgrade=next.doc;this.digest=upgrade.sha256;
      if(release || otter) assert.notEqual(this.digest,manifest.sha256);
      updated=readFileSync(join(directory,this.digest+'.bin'));
      assert.equal(digest(updated),this.digest);
      this.mode='upgrade';
      await this.check(next.signed,this.digest);
    },
    serve(req,res) {
      this.requests++;
      if(req.url===`/orch-packages/${manifest.platform}.json`) {
        if(this.mode==='redirect') {res.writeHead(302,{Location:'/forbidden'}).end();return;}
        const doc=this.mode==='bad-signature'?{...manifest,version:'2.0.0'}:
          this.mode==='upgrade'?upgrade:this.mode==='unhealthy'?unhealthy:
          this.mode==='wrong-platform'?packageNode(binary,'linux-aarch64','1.0.0',privateKey):
          this.mode==='rollback'?packageNode(binary,manifest.platform,'0.9.9',privateKey):manifest;
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify(doc));return true;
      }
      const failure=req.url===`/orch-packages/${unhealthy.sha256}.bin`;
      const newer=upgrade && req.url===`/orch-packages/${upgrade.sha256}.bin`;
      if(!failure && !newer && req.url!==`/orch-packages/${manifest.sha256}.bin`){res.writeHead(404).end();return true;}
      this.transfers++;
      const bytes=failure?broken:newer?updated:this.mode==='bad-bytes'?Buffer.alloc(binary.length):binary;
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range??'');
      const start=range?Number(range[1]):0,end=range?.[2]?Number(range[2]):bytes.length-1;
      if(range) {res.statusCode=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${bytes.length}`);}
      res.setHeader('Accept-Ranges','bytes');res.setHeader('Content-Length',end-start+1);
      res.end(bytes.subarray(start,end+1));return true;
    },
  };
}
