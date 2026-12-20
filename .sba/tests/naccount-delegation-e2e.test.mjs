import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash,generateKeyPairSync,randomBytes,randomUUID,sign as cryptoSign,verify as cryptoVerify} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,sep} from 'node:path';
import {unstable_dev} from 'wrangler';
import {workerConfig} from '../worker-package.mjs';
import {LocalUser,root} from './account-fixture.mjs';

const b64u=buf=>Buffer.from(buf).toString('base64url');
const listen=async s=>{await new Promise((ok,no)=>s.once('error',no).listen(0,'127.0.0.1',ok)); return s.address().port;};

function signRs256Jwt(privateKey,kid,typ,payload) {
  const h=b64u(JSON.stringify({alg:'RS256',typ,kid}));
  const p=b64u(JSON.stringify(payload));
  const sig=cryptoSign('RSA-SHA256',Buffer.from(`${h}.${p}`),privateKey);
  return `${h}.${p}.${b64u(sig)}`;
}

test('same-NAccount EasyEmail delegation, send-approval toggle, and direct Loom WebSocket execution',async()=>{
  const {publicKey:rsaPub,privateKey:rsaPriv}=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...rsaPub.export({format:'jwk'}),kid:'naccount-k1',alg:'RS256',use:'sig'};
  const sentEmails=[];
  const codes=new Map(), accessTokens=new Map(), refreshTokens=new Map();

  let issuerOrigin='', mailOrigin='', orchOrigin='';

  // 1. Mock EasyEmail edge service verifying RS256 NAccount delegation JWTs
  const mailServer=createServer(async(req,res)=>{
    try {
      const auth=req.headers.authorization||'';
      if(!auth.startsWith('Bearer ')) { res.writeHead(401); return res.end('missing bearer'); }
      const parts=auth.slice(7).split('.');
      const header=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));
      const claims=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));
      const okSig=cryptoVerify('RSA-SHA256',Buffer.from(`${parts[0]}.${parts[1]}`),rsaPub,Buffer.from(parts[2],'base64url'));
      if(!okSig || header.typ!=='naccount-delegation+jwt' || claims.tokenType!=='delegation' ||
         claims.aud!=='https://mail.aiaimimi.com' || claims.iss!==issuerOrigin || claims.sub!=='user-A') {
        res.writeHead(403); return res.end(JSON.stringify({error:'invalid delegation token'}));
      }
      const scopes=new Set(String(claims.scope||'').split(' '));
      const u=new URL(req.url,mailOrigin);
      res.setHeader('Content-Type','application/json');
      if(req.method==='GET' && (u.pathname==='/api/v1/orch/status' || u.pathname==='/api/v1/orch/mailboxes')) {
        if(!scopes.has('mail:read')) { res.writeHead(403); return res.end('missing mail:read'); }
        return res.end(JSON.stringify({
          sub:claims.sub,
          counts:{total:1,personal:1,selfHosted:0},
          mailboxes:[{sourceKind:'normal_account',sourceId:'acc_gmail_1',email:'owner@gmail.com',status:'active'}],
        }));
      }
      if(req.method==='GET' && u.pathname==='/api/v1/orch/messages') {
        if(!scopes.has('mail:read')) { res.writeHead(403); return res.end('missing mail:read'); }
        return res.end(JSON.stringify({items:[{id:'m_101',subject:'Deployment green',from:'ops@example.com'}]}));
      }
      if(req.method==='POST' && u.pathname==='/api/v1/orch/send') {
        if(!scopes.has('mail:send')) { res.writeHead(403); return res.end('missing mail:send'); }
        const body=JSON.parse(await new Response(req).text());
        const idem=req.headers['idempotency-key']||'';
        sentEmails.push({idem,body});
        return res.end(JSON.stringify({queued:true,messageId:`msg_${sentEmails.length}`,idempotencyKey:idem}));
      }
    } catch { /* fall through */ }
    res.writeHead(404); res.end(JSON.stringify({error:'not found'}));
  });
  mailOrigin=`http://127.0.0.1:${await listen(mailServer)}`;

  // 2. Mock NAccount OIDC + First-Party App Directory + Delegation & Loom Uplink JWT issuer
  const issuer=createServer(async(req,res)=>{
    try {
      const u=new URL(req.url,issuerOrigin), q=u.searchParams;
      res.setHeader('Content-Type','application/json');
      if(u.pathname==='/.well-known/jwks.json') return res.end(JSON.stringify({keys:[jwk]}));
      if(u.pathname==='/login') {
        assert.equal(q.get('scope'),'openid profile offline_access');
        const sub=q.get('subject')||'user-A';
        const code=randomBytes(24).toString('base64url');
        codes.set(code,{sub,challenge:q.get('code_challenge')});
        const cb=new URL(q.get('redirect_uri'));
        cb.search=new URLSearchParams({code,state:q.get('state')});
        res.writeHead(303,{Location:cb.href}); return res.end();
      }
      if(u.pathname==='/oauth2/v1/token' && req.method==='POST') {
        const form=new URLSearchParams(await new Response(req).text());
        if(form.get('grant_type')==='authorization_code') {
          const tx=codes.get(form.get('code')); codes.delete(form.get('code'));
          const expected=createHash('sha256').update(form.get('code_verifier')).digest('base64url');
          if(!tx || tx.challenge!==expected) { res.writeHead(400); return res.end('{}'); }
          const at=randomBytes(24).toString('base64url'), rt=randomBytes(24).toString('base64url');
          accessTokens.set(at,tx.sub); refreshTokens.set(rt,tx.sub);
          return res.end(JSON.stringify({access_token:at,refresh_token:rt,token_type:'Bearer',expires_in:1800}));
        }
        if(form.get('grant_type')==='refresh_token') {
          const sub=refreshTokens.get(form.get('refresh_token'));
          if(!sub) { res.writeHead(400); return res.end('{}'); }
          const at=randomBytes(24).toString('base64url');
          accessTokens.set(at,sub);
          return res.end(JSON.stringify({access_token:at,token_type:'Bearer',expires_in:1800}));
        }
      }
      const bearer=(req.headers.authorization||'').slice(7);
      const sub=accessTokens.get(bearer);
      if(u.pathname==='/oauth2/v1/userinfo' && sub) {
        return res.end(JSON.stringify({sub,authId:sub,nickname:'Owner A'}));
      }
      if(u.pathname==='/api/orch/v1/directory' && sub) {
        return res.end(JSON.stringify({
          protocol:'naccount.directory.v1',
          issuer:issuerOrigin,
          sub,
          checkedAtMs:Date.now(),
          apps:[
            {appKey:'orchestrator',clientId:'orch-e2e',displayName:'Orchestrator',appBaseUrl:orchOrigin,schedulable:false},
            {appKey:'easyemail',clientId:'easyemail-web',displayName:'NeuroMail',appBaseUrl:'https://mail.aiaimimi.com',
              apiBaseUrl:'https://mail.aiaimimi.com',audience:'https://mail.aiaimimi.com',
              delegationScopes:['mail:read','mail:send','mail:sync'],schedulable:true},
          ],
          looms:[],
        }));
      }
      if(u.pathname==='/api/orch/v1/delegations/token' && req.method==='POST' && sub) {
        const body=JSON.parse(await new Response(req).text());
        assert.equal(body.targetApp,'easyemail');
        const scopes=Array.isArray(body.scopes)&&body.scopes.length?body.scopes.join(' '):'mail:read mail:send mail:sync';
        const iat=Math.floor(Date.now()/1000), exp=iat+120;
        const jwt=signRs256Jwt(rsaPriv,jwk.kid,'naccount-delegation+jwt',{
          iss:issuerOrigin,sub,aud:'https://mail.aiaimimi.com',azp:'orch-e2e',client_id:'easyemail-web',
          appKey:'easyemail',tokenType:'delegation',act:{sub:'orch-e2e'},scope:scopes,jti:randomUUID(),iat,nbf:iat,exp,
        });
        return res.end(JSON.stringify({
          protocol:'naccount.delegation.v1',accessToken:jwt,tokenType:'Bearer',expiresIn:120,expiresAt:exp*1000,
          appKey:'easyemail',clientId:'easyemail-web',audience:'https://mail.aiaimimi.com',apiBaseUrl:'https://mail.aiaimimi.com',scope:scopes,
        }));
      }
    } catch { /* ignore */ }
    res.writeHead(400); res.end('{}');
  });
  issuerOrigin=`http://127.0.0.1:${await listen(issuer)}`;

  // 3. Real Orchestrator Cloudflare Worker (`unstable_dev`)
  const port=4912;
  orchOrigin=`http://127.0.0.1:${port}`;
  const tempBase=join(root,'target','account-fixtures');
  mkdirSync(tempBase,{recursive:true});
  const dir=mkdtempSync(join(realpathSync(tempBase),'orch-delegation-e2e-'));
  const cfg=workerConfig(root,{workerName:'orch-delegation-e2e',snapshotsBucket:'orch-delegation-e2e',naccountClientId:'orch-e2e'});
  cfg.vars={...cfg.vars,ORCH_APP_ORIGIN:orchOrigin,NACCOUNT_TEST_ISSUER:issuerOrigin,ORCH_TEST_EASYEMAIL_API:mailOrigin};
  cfg.dev={ip:'127.0.0.1',port};
  const cfgFile=join(dir,'wrangler.json');
  writeFileSync(cfgFile,JSON.stringify(cfg));
  let worker;
  try {
    worker=await unstable_dev(cfg.main,{
      config:cfgFile,local:true,ip:'127.0.0.1',port,inspectorPort:0,persist:false,
      vars:{...cfg.vars,ORCH_MASTER_SECRET:randomBytes(32).toString('base64url'),ORCH_ADMIN_TOKEN:'unused-admin-token-123456'},
      logLevel:'error',experimental:{watch:false,disableDevRegistry:true,disableExperimentalWarning:true},
    });
    const health=await fetch(`${orchOrigin}/v1/health`);
    assert.equal(health.status,200);

    // Log in owner A via OIDC + PKCE
    const user=new LocalUser(orchOrigin);
    const loginRes=await user.call('/auth/login',{method:'POST'});
    assert.equal(loginRes.status,303);
    const authUrl=new URL(loginRes.headers.get('location'));
    authUrl.searchParams.set('subject','user-A');
    const step2=await fetch(authUrl,{redirect:'manual'});
    const cbUrl=new URL(step2.headers.get('location'));
    const finishRes=await user.call(cbUrl.pathname+cbUrl.search);
    assert.equal(finishRes.status,303);
    user.account=(await (await user.call('/auth/session')).json()).session;
    assert.ok(user.account?.workspace);

    // A. Connected apps discovers NeuroMail / EasyEmail and live Gmail mailbox!
    const connected=await (await user.call('/v1/connected-apps')).json();
    assert.equal(connected.connected,true);
    assert.equal(connected.sub,'user-A');
    assert.equal(connected.easyemail.bound,true);
    assert.equal(connected.easyemail.mailboxes[0].email,'owner@gmail.com');

    // B. Default require_send_approval === false -> send_email executes IMMEDIATELY!
    const initSettings=await (await user.call('/v1/settings')).json();
    assert.equal(initSettings.require_send_approval,false);

    const autoSendRes=await user.call('/v1/tasks',{
      method:'POST',
      body:{
        title:'Auto send status update',
        payload:{
          kind:'app_action',
          app_id:'easyemail',
          action:'send_email',
          params:{sourceKind:'normal_account',sourceId:'acc_gmail_1',to:['friend@example.com'],subject:'Auto',bodyText:'Sent directly'},
        },
      },
    });
    assert.equal(autoSendRes.status,201);
    const autoTask=await autoSendRes.json();
    assert.equal(autoTask.state,'succeeded');
    assert.equal(autoTask.assigned_node_id,'cloud:easyemail');
    assert.equal(sentEmails.length,1);
    assert.equal(sentEmails[0].idem,`orch_${autoTask.task_id}`);

    // C. Enable "发送前审批" -> list_messages still auto-runs, send_email pauses until approved!
    const updatedSettings=await (await user.call('/v1/settings',{method:'PUT',body:{require_send_approval:true}})).json();
    assert.equal(updatedSettings.require_send_approval,true);

    const listRes=await (await user.call('/v1/tasks',{
      method:'POST',
      body:{title:'Read inbox',payload:{kind:'app_action',app_id:'easyemail',action:'list_messages',params:{limit:5}}},
    })).json();
    assert.equal(listRes.state,'succeeded');
    assert.equal(sentEmails.length,1);

    const gatedSend=await (await user.call('/v1/tasks',{
      method:'POST',
      body:{
        title:'Gated outbound email',
        payload:{
          kind:'app_action',
          app_id:'easyemail',
          action:'send_email',
          params:{sourceKind:'normal_account',sourceId:'acc_gmail_1',to:['cto@example.com'],subject:'Gated',bodyText:'Need approval'},
        },
      },
    })).json();
    assert.equal(gatedSend.state,'awaiting_approval');
    assert.equal(sentEmails.length,1,'must not send before explicit approval');

    const approveRes=await user.call(`/v1/tasks/${gatedSend.task_id}/approve`,{method:'POST',body:{approved:true}});
    assert.equal(approveRes.status,200);
    const afterApprove=await (await user.call(`/v1/tasks/${gatedSend.task_id}`)).json();
    assert.equal(afterApprove.state,'succeeded');
    assert.equal(sentEmails.length,2);

    // D. Same-NAccount direct Loom connect + live WebSocket execution!
    const {publicKey:edPub,privateKey:edPriv}=generateKeyPairSync('ed25519');
    const rawEdPub=edPub.export({format:'der',type:'spki'}).subarray(-32);
    const loomId='loom-'+createHash('sha256').update(rawEdPub).digest('hex');
    const jti=randomUUID(), iat=Math.floor(Date.now()/1000);
    const assertion=signRs256Jwt(rsaPriv,jwk.kid,'loom-uplink+jwt',{
      protocol:'loom.uplink.v1',iss:issuerOrigin,sub:'user-A',aud:orchOrigin,azp:'loom-desktop',
      tokenType:'loom_uplink',loomId,publicKey:rawEdPub.toString('base64'),label:'Workstation Loom',
      bindingVersion:1,enrollmentGeneration:1,securityVersion:0,jti,iat,nbf:iat,exp:iat+120,
    });
    const bindMsg=Buffer.from(JSON.stringify(['loom.uplink.v1','bind-ws',issuerOrigin,orchOrigin,jti]));
    const bindSig=cryptoSign(null,bindMsg,edPriv).toString('base64');

    const anon=new LocalUser(orchOrigin);
    const connRes=await anon.call('/v1/loom/connect',{
      method:'POST',
      body:{assertion,signature:bindSig,profile:{os:'windows',tags:['loom']}},
    });
    assert.equal(connRes.status,200);
    const connJson=await connRes.json();
    assert.equal(connJson.canExecute,true);
    assert.equal(connJson.workspace,user.account.workspace);
    assert.equal(connJson.loomId,loomId);

    // Replay of same JTI must be rejected with 409!
    const replayRes=await anon.call('/v1/loom/connect',{method:'POST',body:{assertion,signature:bindSig}});
    assert.equal(replayRes.status,409);

    // Connect WebSocket as Loom node and execute a dispatched Loom action!
    const wsDone=Promise.withResolvers();
    const ws=new WebSocket(connJson.wsUrl);
    ws.addEventListener('open',()=>{
      ws.send(JSON.stringify({
        type:'authenticate',
        attempt_version:1,
        node_id:loomId,
        node_token:connJson.nodeToken,
        profile:{
          node_id:loomId,display_name:'Workstation Loom',os:'windows',tags:['loom'],agents:[],
          apps:[{app_id:'loom',display_name:'Workstation Loom',protocol:'loom_http',healthy:true}],
          workspaces:[],lan:{lan_segment_id:'naccount-uplink',local_ips:[],peer_probe_port:null,project_origin_id:null},
          metrics:{cpu_usage_pct:4,free_mem_mib:8192,free_disk_gib:64,active_tasks:0,max_concurrency:4},
          online:true,last_heartbeat_ms:Date.now(),
        },
      }));
    });
    let welcomed=false;
    ws.addEventListener('message',ev=>{
      const frame=JSON.parse(String(ev.data));
      if(frame.type==='welcome') welcomed=true;
      if(frame.type==='dispatch_task') {
        const t=frame.task;
        ws.send(JSON.stringify({
          type:'task_log_batch',task_id:t.task_id,attempt:{turn_count:0,retry_count:0},
          entries:[{stream:'stdout',message:JSON.stringify({ok:true,loomId}),ts_ms:Date.now()}],
        }));
        ws.send(JSON.stringify({
          type:'task_state_update',task_id:t.task_id,attempt:{turn_count:0,retry_count:0},
          state:'succeeded',exit_code:0,summary:'Executed by NAccount-bound Loom',ts_ms:Date.now(),
        }));
        wsDone.resolve(t.task_id);
      }
    });
    const waitWelcome=Date.now();
    while(!welcomed && Date.now()-waitWelcome<5000) await new Promise(r=>setTimeout(r,30));
    assert.equal(welcomed,true);

    const loomTask=await (await user.call('/v1/tasks',{
      method:'POST',
      body:{title:'Inspect Loom status',payload:{kind:'app_action',app_id:'loom',action:'status',params:{}}},
    })).json();
    const finishedId=await Promise.race([wsDone.promise,new Promise((_,rej)=>setTimeout(()=>rej(Error('ws timeout')),5000))]);
    assert.equal(finishedId,loomTask.task_id);
    await new Promise(r=>setTimeout(r,80));
    const finalLoomTask=await (await user.call(`/v1/tasks/${loomTask.task_id}`)).json();
    assert.equal(finalLoomTask.state,'succeeded');
    assert.equal(finalLoomTask.assigned_node_id,loomId);
    ws.close();
  } finally {
    await worker?.stop();
    await new Promise(done=>issuer.close(done));
    await new Promise(done=>mailServer.close(done));
    rmSync(dir,{recursive:true,force:true});
  }
});
