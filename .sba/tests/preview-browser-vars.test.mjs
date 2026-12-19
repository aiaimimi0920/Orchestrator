import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {workerConfig} from '../worker-package.mjs';
import {previewBrowserVars} from '../preview-browser-vars.mjs';
import {configuration} from '../../apps/orch-cf-worker/account/identity.mjs';
import {authRoute} from '../../apps/orch-cf-worker/account/session.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const packaged=id=>workerConfig(root,{workerName:'fixture',snapshotsBucket:'fixture',
  workerOrigin:'https://service-alias.invalid',naccountClientId:id});
const source=packaged('source-fixture').vars;
const draft={browserOrigin:'https://preview.invalid',naccountClientId:'preview-fixture'};
const registration={clientId:'preview-fixture',redirectUri:'https://preview.invalid/auth/callback'};

test('preview-only bindings reach the actual login handler without changing the source callback',async()=>{
  const preview=packaged(draft.naccountClientId);
  Object.assign(preview.vars,previewBrowserVars(source,draft,registration));
  for(const [vars,callback,client] of [
    [preview.vars,registration.redirectUri,registration.clientId],
    [source,'https://orch.yamiyu.com/auth/callback','source-fixture'],
  ]) {
    const cfg=configuration({...vars,ORCH_MASTER_SECRET:'synthetic-local-only'});
    // Only grant creation is simulated. Do not follow the returned OAuth redirect.
    const env={BROWSER_GRANT:{idFromName:id=>id,get:()=>({fetch:()=>Response.json(true)})}};
    const res=await authRoute(new Request(cfg.origin+'/auth/login',{method:'POST',headers:{Origin:cfg.origin}}),env,cfg);
    assert.equal(res.status,303);
    const login=new URL(res.headers.get('location'));
    assert.equal(login.searchParams.get('redirect_uri'),callback);
    assert.equal(login.searchParams.get('client_id'),client);
  }
});

test('no inferred origin, inherited identity or partial registration',()=>{
  for(const browserOrigin of [undefined,'http://preview.invalid',draft.browserOrigin+'/',
    source.ORCH_APP_ORIGIN,source.ORCH_APP_ORIGIN+':8443'])
    assert.throws(()=>previewBrowserVars(source,{...draft,browserOrigin},registration),/browser-(host|origin)/);
  for(const naccountClientId of [undefined,source.NACCOUNT_CLIENT_ID])
    assert.throws(()=>previewBrowserVars(source,{...draft,naccountClientId},registration),/independent-client/);
  for(const record of [undefined,{...registration,clientId:'other'},{...registration,redirectUri:registration.redirectUri+'/'}])
    assert.throws(()=>previewBrowserVars(source,draft,record),/registration-mismatch/);
});
