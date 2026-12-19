// In-memory App layout and a single long-lived synthetic app-server. No model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const [root,...args]=process.argv.slice(2);
const send=v=>process.stdout.write(JSON.stringify(v)+'\n');
const {session,hc,cwd,core}=JSON.parse(readFileSync(join(root,'fixture.json'),'utf8'));
const expected=['--no-daemon','--sandbox','read-only','--ask-for-approval','never','app-server','--stdio'];
if (args.includes('--help')) {
  assert.deepEqual(args,[...expected,'--help']);
  console.log('--stdio');
} else if (args[0]==='ls') {
  assert.equal(process.env.HC_SESSION,session);
  const control=(...args)=>JSON.parse(execFileSync(hc,[...args,'--json'],{encoding:'utf8',windowsHide:true,timeout:5000}));
  assert.equal(control('server','status').core.id,core);
  const tabs=control('ls').terminals.map(t=>{
    const term=control('get',t.address);
    return {id:term.labels['herdr.tab'],terminals:[{
      terminal:existsSync(join(root,'wrong-pane'))?'t999999':t.address,pane:'pn1'
    }]};
  });
  send({spaces:[{id:'spdemo',machine:null,folder:existsSync(join(root,'wrong-folder'))?root:cwd,tabs}]});
} else {
  assert.deepEqual(args,expected);
  assert.ok(!Object.keys(process.env).some(k=>k.toUpperCase().startsWith('ORCH_')));
  assert.equal(process.env.HC_SESSION,undefined);
  assert.equal(process.env.FIXTURE_SECRET,undefined);
  assert.equal(process.cwd(),cwd);
  assert.equal(process.env.CODEX_HOME,join(root,'private-home'));
  function descendant(phase) {
    // No inherited streams or shutdown handler. This independent sleeper
    // cannot die merely because its parent lost its stdio connection.
    const child=spawn(join(root,'synthetic.exe'),['--hold'],{windowsHide:true,stdio:'ignore'});
    assert.ok(child.pid);
    writeFileSync(join(root,phase+'.pid'),String(child.pid),{flag:'wx'});
    child.unref();
  }
  let n=0, threadId='session-'+process.pid;
  const complete=status=>send({method:'turn/completed',params:{threadId,turn:{id:'turn-'+n,status,error:null}}});
  const answer=()=>{
    send({method:'item/completed',params:{threadId,turnId:'turn-'+n,item:{type:'agentMessage',phase:'final_answer',text:'private answer '+n}}});
    complete('completed');
  };
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params,result}=JSON.parse(line);
    if(method==='initialize') {
      assert.equal(params.clientInfo.title,null);
      assert.equal(params.capabilities.requestAttestation,false);
      send({id,result:{userAgent:'test'}});
    }
    else if(method==='initialized') continue;
    else if(method==='thread/start') {
      assert.equal(params.approvalPolicy,'never');
      assert.equal(params.sandbox,'read-only');
      assert.equal(params.cwd,cwd);
      assert.equal(params.ephemeral,true);
      assert.equal(params.dynamicTools[0].name,'orch_ask');
      send({id,result:{thread:{id:threadId,ephemeral:true},cwd,approvalPolicy:'never',
        sandbox:{type:existsSync(join(root,'bad-sandbox'))?'workspaceWrite':'readOnly',networkAccess:false}}});
    } else if (method==='turn/start'){
      n++;
      assert.equal(params.threadId,threadId);
      assert.equal(params.input[0].text,'private prompt '+n);
      const ack=()=>send({id,result:{turn:{id:'turn-'+n,status:'inProgress'}}});
      if(n===1 && existsSync(join(root,'stall-turn'))) {
        descendant('disconnect');
        ack();
        writeFileSync(join(root,'turn-started'),'1',{flag:'wx'});
        continue;
      }
      if(n===1 && existsSync(join(root,'succeed-turn'))) {
        descendant(existsSync(join(root,'crash-node'))?'crash':'release');
        ack();
        answer();
        continue;
      }
      if(n!==2 && n!==4) ack();
      if(n<=2) send({id:'question-'+n,method:'item/tool/call',params:{
        threadId,turnId:'turn-'+n,tool:'orch_ask',namespace:null,arguments:{question:'approve '+n+'?'}
      }});
      else if(n===4) answer();
      else if(n===5) send({method:'turn/completed',params:{threadId,turn:{id:'turn-1',status:'completed',error:null}}});
      if(n===2 || n===4) ack();
    } else if(method==='turn/interrupt'){
      assert.equal(params.turnId,'turn-3');
      send({id:'question-3',method:'item/tool/call',params:{
        threadId,turnId:'turn-3',tool:'orch_ask',namespace:null,arguments:{question:'too late'}
      }});
      complete('interrupted');
      send({id,result:{}});
    } else {
      assert.equal(id,'question-'+n);
      assert.equal(result.success,n!==3);
      if(n!==3) answer();
    }
  }
}
