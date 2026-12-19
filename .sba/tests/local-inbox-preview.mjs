// Starts a disposable training Hub, never seeds production or an existing Hub.
import { unstable_dev } from 'wrangler';
import { mkdtempSync,writeFileSync,accessSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { workerConfig } from '../worker-package.mjs';
import { seedInbox } from './inbox-fixtures.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const nodeBin=join(root,'target','debug',process.platform==='win32'?'orch-node.exe':'orch-node');
accessSync(nodeBin);
const directory=mkdtempSync(join(tmpdir(),'orch-inbox-preview-'));
const config=workerConfig(root,{workerName:'orch-inbox-demo',snapshotsBucket:'orch-inbox-demo'});
// This explicitly local, legacy preview is not the production entrypoint.
config.main=join(root,'apps/orch-cf-worker/build/worker/shim.mjs');
config.durable_objects.bindings=config.durable_objects.bindings.filter(b=>b.name==='HUB_COORDINATOR');
config.migrations=config.migrations.slice(0,1);
delete config.assets.run_worker_first;
const path=join(directory,'wrangler.json');
writeFileSync(path,JSON.stringify(config));
const port=Number(process.argv[2]||4892);
if (!Number.isSafeInteger(port)||port<1024||port>65535) throw Error('invalid preview port');
// Use an unpredictable admin token while a real node is connected. Stop the
// node before opening the ready-to-use preview with the loopback dev password.
const token=randomBytes(24).toString('hex'), master=randomBytes(32).toString('hex');
const launch=(admin)=>unstable_dev(config.main,{config:path,local:true,ip:'127.0.0.1',port,inspectorPort:0,logLevel:'error',
  persist:true,persistTo:join(directory,'state'),vars:{...config.vars,ORCH_ADMIN_TOKEN:admin,ORCH_MASTER_SECRET:master},
  experimental:{watch:false,disableDevRegistry:true,disableExperimentalWarning:true}});
let worker=await launch(token);
try {
  const origin=`http://127.0.0.1:${worker.port}`;
  if(worker.port!==port) throw Error('requested preview port is occupied');
  const health=await fetch(origin+'/v1/health',{redirect:'error',signal:AbortSignal.timeout(60000)});
  if(health.status!==200 || (await health.json()).status!=='ok') throw Error('preview failed readiness check');
  const fixtures=await seedInbox({origin,token,directory,nodeBin});
  if(process.argv.includes('--check-cli')) {
    const {checkResources}=await import('./resource-cli.mjs');
    await checkResources({root,origin,token,directory});
  }
  await worker.stop();
  worker=await launch('orch_dev_admin_token_change_me');
  if(worker.port!==port) throw Error('requested preview port is occupied after restart');
  const read=await fetch(`${origin}/v1/task-inbox`,{headers:{Authorization:'Bearer orch_dev_admin_token_change_me'}});
  if(!read.ok || (await read.json()).tasks.length!==2) throw Error('seeded preview did not survive restart');
  console.log('READY',origin,JSON.stringify(fixtures),'(disposable records; execution node stopped)');
  if(process.argv.includes('--check-browser')) {
    const {checkInbox}=await import('./check-inbox-browser.mjs');
    await checkInbox(origin);
  } else {
    await new Promise(resolve=>{process.once('SIGINT',resolve);process.once('SIGTERM',resolve);});
  }
} finally {await worker.stop();}
