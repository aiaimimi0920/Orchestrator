import {localFixture,LocalUser} from './account-fixture.mjs';
const port=Number(process.argv[2]||4894);
if(!Number.isSafeInteger(port)||port<1024||port>65535) throw Error('invalid loopback port');
const f=await localFixture(port,{cloudNode:process.argv.includes('--cloud-node')});
try {
  for(const sub of ['A','B']) {
    const u=new LocalUser(f.origin);await u.login(sub);
    const r=await u.call('/v1/tasks',{method:'POST',body:{title:`${sub} 的待审批示例`,requires_approval:true,
      payload:{kind:'build_test',command:'node',args:['--version'],env:{}}}});
    if(r.status!==201) throw Error(`seed: ${r.status}`);
    await u.call('/auth/logout',{method:'POST'});
  }
  console.log('READY',f.origin,'(synthetic issuer and users, isolated data, no execution nodes)');
  await new Promise(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});
} finally {await f.close();}
