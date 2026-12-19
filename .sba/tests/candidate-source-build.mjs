// Local build projection only. Never imports the SBA driver or invokes Wrangler.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const base='7ffa1fc43f286dd507e04c6bc691cc8152e639b4';
const git=(...args)=>execFileSync('git',['--no-optional-locks','-C',root,...args],{windowsHide:true});
const names=(dir,words)=>words.split(' ').map(name=>`${dir}/${name}`);
// File-level delta, not ownership approval. Never copy whole WIP directories.
const overlay=[
  'wrangler.jsonc','apps/web/dist/index.html',
  ...names('.sba','deployer.mjs deployment.json manifest.json worker-package.mjs'),
  ...names('apps/orch-cf-worker/account','entry.mjs workspace.mjs catalog-sync.mjs enrollment.mjs identity.mjs loom-registry.mjs session.mjs'),
  ...names('apps/orch-cf-worker/src','lib.rs storage.rs edge_http.rs inbox.rs'),
  ...names('crates/orch-engine/src','lib.rs dispatch.rs inbox.rs looms.rs mcp.rs ports.rs resources.rs workflow.rs'),
  ...names('crates/orch-mcp/src','lib.rs catalog.rs'),
  ...names('crates/orch-protocol/src','lib.rs loom.rs'),
];
const fixed=['Cargo.toml','Cargo.lock',...names('.sba','springbok.mjs first-publish-recovery.mjs staging-lifecycle.mjs package.json package-lock.json')];
const tree=git('ls-tree','-r','--name-only',base,'--','apps','crates').toString().trim().split('\n');
for(const p of tree){
  // Non-Worker members need only manifests and target roots for Cargo resolution.
  if(!/^(?:apps|crates)\/orch-[^/]+\//.test(p)) continue;
  if(/\/Cargo\.toml$|\/src\/(?:lib|main)\.rs$/.test(p) ||
    (/^(?:apps\/orch-cf-worker|crates\/orch-(?:engine|mcp|protocol|router|vault))\//.test(p) &&
      /\.rs$/.test(p) && !/\/tests(?:\/|\.rs)/.test(p))) fixed.push(p);
}
assert.equal(git('rev-parse','HEAD').toString().trim(),base,'review new baseline');
const inventoryOnly=process.argv.length===3 && process.argv[2]==='--inventory-only';
assert.ok(process.argv.length===2 || inventoryOnly,'expected no arguments or --inventory-only');
const target=realpathSync(join(root,'target'));
assert.ok(target.startsWith(root+sep));
const run=mkdtempSync(join(target,'source-projection-'));
const manifest={base,files:{}};
const sha=b=>createHash('sha256').update(b).digest('hex');
for(const p of [...new Set([...fixed,...overlay])].sort()){
  const wip=overlay.includes(p);
  if(wip) assert.equal(realpathSync(join(root,p)),resolve(root,p),'no linked WIP inputs');
  const bytes=wip?readFileSync(join(root,p)):git('show',`${base}:${p}`);
  const dest=join(run,'src',p);
  mkdirSync(dirname(dest),{recursive:true});writeFileSync(dest,bytes,{flag:'wx'});
  manifest.files[p]={from:wip?'worktree':'base',sha256:sha(bytes)};
}
const bytes=JSON.stringify(manifest,null,2)+'\n';
writeFileSync(join(run,'inputs.json'),bytes);
console.log(`inputs SHA-256=${sha(bytes)}; ${run}; overlay=${overlay.length}`);
assert.equal(sha(bytes),'45b126902d66c33517b5b4aeb294f1b64bdfe987893ebfef5586c8401268a752',
  'source bytes changed; review the manifest before rebuilding');
const cfg=JSON.parse(readFileSync(join(run,'src/wrangler.jsonc')));
assert.equal(cfg.main,'apps/orch-cf-worker/account/entry.mjs');
assert.equal(resolve(run,'src',cfg.assets.directory),join(run,'src','apps','web','dist'));
if(inventoryOnly) { console.log('PASS: pinned inventory only; no build requested');process.exit(0); }
const cache=join(process.env.LOCALAPPDATA,'worker-build');
const tool=realpathSync(join(target,'sba-tools/bin/worker-build.exe'));
const esbuild=realpathSync(join(cache,'esbuild-win32-x64-0.27.3/esbuild.exe'));
const bindgen=realpathSync(join(cache,'wasm-bindgen-x86_64-pc-windows-msvc-0.2.130/wasm-bindgen.exe'));
const env={};
for(const k of Object.keys(process.env)) if(/^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|SystemDrive|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles(?:\(x86\))?|LIB|LIBPATH|INCLUDE|TEMP|TMP|CARGO_HOME|RUSTUP_HOME|CARGO_BUILD_JOBS|CARGO_INCREMENTAL)$/i.test(k))
  env[k]=process.env[k];
Object.assign(env,{CARGO_TARGET_DIR:target,CARGO_NET_OFFLINE:'true',ESBUILD_BIN:esbuild,WASM_BINDGEN_BIN:bindgen});
const cwd=join(run,'src/apps/orch-cf-worker');
const exec=(bin,args)=>execFileSync(bin,args,{cwd,env,windowsHide:true,encoding:'utf8'});
assert.equal(exec(tool,['--version']).trim(),'0.7.5');
assert.ok(exec('rustup',['target','list','--installed']).split(/\s+/).includes('wasm32-unknown-unknown'));
assert.match(exec(bindgen,['--version']),/\b0\.2\.130\b/);
assert.equal(exec(esbuild,['--version']).trim(),'0.27.3');
execFileSync(tool,['--release','--no-opt','--','--locked','--offline'],{cwd,env,windowsHide:true,stdio:'inherit'});
exec(esbuild,[join(run,'src',cfg.main),'--bundle','--format=esm','--platform=neutral','--external:cloudflare:*',
  '--loader:.wasm=file',`--outdir=${join(run,'bundle')}`,`--metafile=${join(run,'bundle-inputs.json')}`]);
const meta=JSON.parse(readFileSync(join(run,'bundle-inputs.json')));
assert.ok(Object.keys(meta.inputs).some(p=>p.endsWith('.wasm')));
for(const p of Object.keys(meta.inputs)) assert.ok(realpathSync(resolve(cwd,p)).startsWith(join(run,'src')+sep));
console.log('PASS: projected Worker release build and local module bundle; NOT a deployment or sourceSha');
