// Create a standalone, private Node package without installing dependencies or publishing it.
import {copyFile,mkdir,writeFile,chmod} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
if(process.argv.length!==3) throw Error('usage: node apps/orch-cli/compute/pack.mjs <new directory>');
const dir=resolve(process.argv[2]);
await mkdir(dir);
const files=['apps/orch-cli/compute/sdk.cjs','apps/orch-cli/compute/io.cjs','apps/orch-cli/compute/orch.cjs',
  'apps/orch-cli/compute/login.cjs','apps/orch-cli/compute/lifecycle.cjs','apps/orch-cli/compute/cold-wake.cjs',
  'apps/orch-cli/compute/finish.cjs','apps/orch-cli/compute/finish-worker.cjs','apps/orch-cli/compute/finish-store.cjs',
  'apps/orch-cli/compute/cold-operator.cjs','apps/orch-cli/compute/cold-service.cjs','apps/orch-cli/compute/session-resume.cjs',
  'apps/orch-cli/compute/demand.cjs','apps/orch-cli/compute/scheduler.cjs','apps/orch-cli/compute/edge-native.cjs',
  'apps/orch-cli/compute/edge-host.ps1','apps/orch-cli/compute/extension/manifest.json','apps/orch-cli/compute/extension/worker.js',
  'apps/orch-cli/compute/session-host.cjs','apps/orch-cli/compute/edge-demand.cjs','apps/orch-cli/compute/probe/main.rs',
  'apps/orch-node/cloud-edge.py','apps/orch-node/cloud-resident.py','apps/orch-node/cloud-relay.py','apps/orch-node/cloud-launch.py',
  'apps/web/src/compute-plan.cjs','apps/web/src/cloud-projects.js'];
for(const name of files) {
  await mkdir(dirname(join(dir,name)),{recursive:true});
  await copyFile(new URL('../../../'+name,import.meta.url),join(dir,name));
}
await chmod(join(dir,files[2]),0o755);
await writeFile(join(dir,'package.json'),JSON.stringify({name:'@orch/compute',version:'0.2.0',private:true,
  engines:{node:'>=22'},main:files[0],bin:{orch:files[2]},files},null,2)+'\n',{flag:'wx'});
