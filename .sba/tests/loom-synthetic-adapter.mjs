// Test-only shim. Do not resolve any Herdr or AI CLI from PATH.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {isolatedControl} from './loom-isolated-core.mjs';

const [root,...args]=process.argv.slice(2);
const send=v=>process.stdout.write(JSON.stringify(v)+'\n');
const {cwd,core}=JSON.parse(readFileSync(join(root,'cwd.json'))),state=join(root,'terminal.json');
const terminal=()=>JSON.parse(readFileSync(state));
const address='tfixture';
if(core!==null && args[0]!=='--no-daemon') {
  const op=['ls','get','run','server'].includes(args[0])?args[0]:'other';
  try {
    send(isolatedControl(core,args));
  } catch(error) {
    // Never forward command lines, private paths or adapter responses.
    const stack=Array.from(String(error.stack).matchAll(/loom-isolated-core\.mjs:(\d+):/g),match=>match[1]);
    const code=/^[A-Z_]+$/.test(error.code)?error.code:'unknown';
    const status=Number.isSafeInteger(error.actual)?error.actual:null;
    writeFileSync(join(root,'control-failure.json'),JSON.stringify({op,code,stack,status}));
    process.exitCode=1;
  }
}
else if(args.includes('--help')) console.log('--stdio');
else if(args[0]==='server') send({core:{id:'synthetic-core'}});
else if(args[0]==='get') send(terminal());
else if(args[0]==='ls' && args.includes('--json')) send({terminals:[]});
else if(args[0]==='ls') {
  const tabs=existsSync(state)?[{id:terminal().labels['herdr.tab'],terminals:[{terminal:address,pane:'synthetic'}]}]:[];
  send({spaces:[{id:'spdemo',machine:null,folder:cwd,tabs}]});
} else if(args[0]==='run') {
  assert.equal(args[args.indexOf('--cwd')+1],cwd);
  const labels=Object.fromEntries(args.flatMap((v,i)=>v==='--label'?[args[i+1].split('=')]:[]));
  const pid=Number(process.env.FIXTURE_HOST_PID);assert.ok(pid>0);
  writeFileSync(state,JSON.stringify({pid,address,cwd,labels,created_ms:Date.now(),name:args[args.indexOf('--name')+1],keep:false,state:'live'}),{flag:'wx'});
  send({address});
} else {
  assert.deepEqual(args,['--no-daemon','--sandbox','workspace-write','--ask-for-approval','never','app-server','--stdio']);
  assert.equal(process.cwd(),cwd);assert.equal(process.env.CODEX_HOME,join(root,'private-home'));
  assert.ok(!Object.keys(process.env).some(k=>/^(ORCH_|LOOM_)/i.test(k)));
  const sandbox={type:'workspaceWrite',writableRoots:[],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true};
  const threadId='synthetic-'+process.pid;
  let n=0,pages=0;
  for await(const line of createInterface({input:process.stdin})) {
    const {id,method,params}=JSON.parse(line);
    if(method==='initialize') send({id,result:{userAgent:'test'}});
    else if(method==='initialized') continue;
    else if(method==='model/list') {
      assert.equal(params.includeHidden,false);
      assert.equal(params.cursor,pages?'next':null);
      const model=pages?'gpt-6.1-sol':'gpt-6.2-sol';
      send({id,result:{data:[{model,hidden:false}],nextCursor:pages++?null:'next'}});
    } else if(method==='thread/start') {
      assert.equal(pages,2);assert.equal(params.model,'gpt-6.1-sol');assert.equal(params.allowProviderModelFallback,false);
      assert.equal(params.cwd,cwd);assert.equal(params.approvalPolicy,'never');assert.equal(params.sandbox,'workspace-write');
      assert.deepEqual(params.config.sandbox_workspace_write,{writable_roots:[],network_access:false,exclude_tmpdir_env_var:true,exclude_slash_tmp:true});
      send({id,result:{thread:{id:threadId,ephemeral:true},model:params.model,cwd,approvalPolicy:'never',sandbox}});
    } else {
      assert.equal(pages,2);assert.equal(method,'turn/start');assert.equal(params.threadId,threadId);assert.equal(params.approvalPolicy,'never');
      assert.deepEqual(params.sandboxPolicy,sandbox);assert.ok(params.input[0].text.endsWith(n?'fixture two':'fixture one'));
      const turnId='turn-'+(++n);
      writeFileSync('synthetic-result.txt',String(n));
      send({id,result:{turn:{id:turnId,status:'inProgress'}}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',error:null,items:[{type:'agentMessage',text:'fixture done'}]}}});
    }
  }
}
