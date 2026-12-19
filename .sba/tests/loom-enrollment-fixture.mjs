// Synthetic issuer only: not a substitute for the real NAccount boundary.
import {createHash,generateKeyPairSync,randomBytes,sign,verify} from 'node:crypto';
const random=()=>randomBytes(32).toString('base64url');
export function enrollmentFixture(origin) {
  const tickets=new Map(), keys=new Map(), generations=new Map(), bindings=new Map(), tokens=new Map();
  const credentials={NACCOUNT_ORCH_CLIENT_ID:'orch-enrollment-fixture',NACCOUNT_ORCH_CLIENT_SECRET:random()};
  const stats={tokens:0,consumes:0,statuses:0};
  let issuerOrigin=origin;
  const reply=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
  return {credentials,stats,
    installationSigner(subject,device='default') {
      const pair=keys.get(`${subject}:${device}`);
      return {publicKey:pair.publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64'),
        signBytes:bytes=>sign(null,bytes,pair.privateKey)};
    },
    setIssuer(value) {issuerOrigin=value;},
    receipt(subject,workspace,loomId,generation,catalog,device='default') {
      const pair=keys.get(`${subject}:${device}`),bindingVersion=1,catalogRevision=catalog.catalogRevision;
      const scope=[origin,workspace,loomId,bindingVersion,generation];
      const submissionDigest=createHash('sha256').update(JSON.stringify(['loom.catalog.publish.v1',...scope,catalog])).digest('base64url');
      const proof=JSON.stringify(['loom.catalog.receipt.v1',...scope,catalogRevision,submissionDigest]);
      return {bindingVersion,enrollmentGeneration:generation,catalogRevision,submissionDigest,
        publicKey:pair.publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64'),
        signature:sign(null,Buffer.from(proof),pair.privateKey).toString('base64')};
    },
    publish(subject,workspace,loomId,generation,catalog,device='default') {
      const key=keys.get(`${subject}:${device}`),bindingVersion=1;
      const payload=JSON.stringify(['loom.catalog.publish.v1',origin,workspace,loomId,bindingVersion,generation,catalog]);
      return {bindingVersion,enrollmentGeneration:generation,catalog,
        publicKey:key.publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('base64'),
        signature:sign(null,Buffer.from(payload),key.privateKey).toString('base64')};
    },
    issue(subject,{device='default',generation,overrides={}}={}) {
      const name=`${subject}:${device}`;
      if(!keys.has(name)) keys.set(name,generateKeyPairSync('ed25519'));
      const key=keys.get(name), raw=key.publicKey.export({format:'der',type:'spki'}).subarray(-32);
      const ticket=random(), next=generation??(generations.get(name)||0)+1;
      generations.set(name,Math.max(next,generations.get(name)||0));
      const record={protocol:'loom.enrollment.v1',subject,audience:origin,
        loomId:'loom-'+createHash('sha256').update(raw).digest('hex'),publicKey:raw.toString('base64'),
        bindingVersion:1,enrollmentGeneration:next,label:`演示 Loom ${subject}`,
        verifiedAt:Date.now(),expiresAt:Date.now()+120000,...overrides};
      bindings.set(record.loomId,{subject,loomId:record.loomId,publicKey:record.publicKey,
        bindingVersion:record.bindingVersion,enrollmentGeneration:record.enrollmentGeneration,
        status:'active',revokedAt:null});
      // Matches NAccount's canonical consume proof: ["loom.enrollment.v1", "consume", issuer, audience, ticket].
      const payload=Buffer.from(JSON.stringify(['loom.enrollment.v1','consume',issuerOrigin,origin,ticket]));
      tickets.set(ticket,{record,key:key.publicKey,payload,used:false});
      return {ticket,signature:sign(null,payload,key.privateKey).toString('base64')};
    },
    setBindingState(loomId,nextStatus) {
      const b=bindings.get(loomId);
      if(!b) throw Error(`unknown fixture binding ${loomId}`);
      b.status=nextStatus;
      if(nextStatus==='revoked') {b.bindingVersion+=1;b.revokedAt=Date.now();}
      return {...b};
    },
    token(data,req,res) {
      if(data.get('grant_type')!=='client_credentials') return false;
      stats.tokens++;
      const scope=data.get('scope');
      const expected='Basic '+Buffer.from(`${credentials.NACCOUNT_ORCH_CLIENT_ID}:${credentials.NACCOUNT_ORCH_CLIENT_SECRET}`).toString('base64');
      if(req.headers.authorization!==expected || data.get('client_id')!==credentials.NACCOUNT_ORCH_CLIENT_ID ||
          !['loom.enroll.consume','loom.binding.status'].includes(scope)) reply(res,401,{error:'fixture_service_denied'});
      else {
        const access_token=random(), expires_in=60;
        tokens.set(access_token,scope);
        reply(res,200,{access_token,token_type:'Bearer',expires_in,
          expires_on:Math.floor(Date.now()/1000)+expires_in,scope});
      }
      return true;
    },
    async consume(req,res,url) {
      if(url.pathname!=='/api/loom/v1/enrollment/consume') return false;
      stats.consumes++;
      const access=req.headers.authorization?.slice(7);
      const granted=tokens.get(access);tokens.delete(access);
      if(req.method!=='POST' || granted!=='loom.enroll.consume') {reply(res,401,{error:'fixture_service_denied'});return true;}
      const data=await new Response(req).json(), found=tickets.get(data.ticket);
      if(!found || Object.keys(data).sort().join(',')!=='audience,signature,ticket' || data.audience!==origin ||
          !verify(null,found.payload,found.key,Buffer.from(data.signature,'base64'))) reply(res,403,{error:'fixture_ticket_denied'});
      else if(found.used) reply(res,409,{error:'fixture_ticket_consumed'});
      else {found.used=true;reply(res,200,{...found.record,issuer:issuerOrigin});}
      return true;
    },
    async status(req,res,url) {
      if(url.pathname!=='/api/loom/v1/bindings/status') return false;
      stats.statuses++;
      const access=req.headers.authorization?.slice(7);
      const granted=tokens.get(access);tokens.delete(access);
      if(req.method!=='POST' || granted!=='loom.binding.status') {reply(res,403,{error:'LOOM_CONSUMER_DENIED'});return true;}
      const data=await new Response(req).json();
      if(!data || Object.keys(data).sort().join(',')!=='audience,loomId,nonce' ||
          data.audience!==origin || !/^[A-Za-z0-9_-]{43}$/.test(data.nonce)) {
        reply(res,400,{error:'LOOM_INPUT_INVALID'});return true;
      }
      const found=bindings.get(data.loomId);
      if(!found) {reply(res,404,{error:'LOOM_BINDING_NOT_FOUND'});return true;}
      const checkedAtMs=Date.now();
      reply(res,200,{protocol:'loom.binding.status.v1',issuer:issuerOrigin,audience:origin,nonce:data.nonce,
        subject:found.subject,loomId:found.loomId,publicKey:found.publicKey,bindingVersion:found.bindingVersion,
        enrollmentGeneration:found.enrollmentGeneration,status:found.status,revokedAt:found.revokedAt,
        checkedAtMs,validUntilMs:checkedAtMs+30000});
      return true;
    },
  };
}
