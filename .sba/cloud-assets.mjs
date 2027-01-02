import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// A fresh staging directory: never expose arbitrary files from target/ or the checkout.
export function stageCloudAssets(config,root,dir,binary) {
  const node=readFileSync(binary);
  if(node.length<64 || node.length>24*1024*1024 || node.subarray(0,6).toString('hex')!=='7f454c460201' ||
     ![2,3].includes(node.readUInt16LE(16)) || node.readUInt16LE(18)!==62) throw Error('expected Linux x86_64 orch-node');
  const directory=join(dir,'cloud-assets');
  mkdirSync(directory);
  const put=(name,data)=>writeFileSync(join(directory,name),data,{flag:'wx'});
  put('index.html',readFileSync(join(root,'apps/web/dist/index.html')));
  const pin=(name,data)=>{
    const digest=createHash('sha256').update(data).digest('hex');
    put(`${name}-${digest}`,data);
    return digest;
  };
  const assets={node:pin('orch-node',node),bootstrap:pin('orch-launch',readFileSync(join(root,'apps/orch-node/cloud-launch.py')))};
  config.assets.directory=directory;
  config.define={...config.define,__ORCH_REMOTE_PROBE__:JSON.stringify(pin('orch-probe',readFileSync(join(root,'apps/orch-node/remote-probe.py'))))};
  config.define={...config.define,__ORCH_CLOUD_ASSETS__:JSON.stringify(assets)};
}
