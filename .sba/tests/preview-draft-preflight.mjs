// Offline diagnostic for a pinned platform contract; no deployment inputs or vault access.
import {readFileSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {workerConfig} from '../worker-package.mjs';
import {configuration} from '../../apps/orch-cf-worker/account/identity.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const declaration=JSON.parse(readFileSync(new URL('../deployment.json',import.meta.url),'utf8'));

// Compare the packaged runtime, not the Worker target URL. callback is the
// expected exact registration in the synthetic draft, NOT an issuer lookup.
export function inspectPair(source,preview) {
  const issues=[];
  const resolved=[source,preview].map((side,i)=>{
    const label=i?'preview':'source';
    const cfg=configuration({ORCH_APP_ORIGIN:side?.origin,NACCOUNT_CLIENT_ID:side?.client,
      ORCH_MASTER_SECRET:'unused-synthetic-placeholder'});
    if(!cfg || cfg.local) issues.push(`${label}:invalid-runtime`);
    if(!cfg || cfg.redirect!==side.callback) issues.push(`${label}:callback-mismatch`);
    if(typeof side?.secretAlias!=='string' || !/^fixture-ref-[a-z]+$/.test(side.secretAlias))
      issues.push(`${label}:unknown-secret-reference`);
    return cfg;
  });
  const [a,b]=resolved;
  if(a && b) {
    if(new URL(a.origin).hostname.replace(/\.$/,'')===new URL(b.origin).hostname.replace(/\.$/,''))
      issues.push('shared-browser-host'); // Cookie scope ignores port.
    if(a.redirect===b.redirect) issues.push('shared-runtime-callback');
    if(a.client===b.client) issues.push('shared-runtime-client');
  }
  if(source?.secretAlias && source.secretAlias===preview?.secretAlias) issues.push('shared-secret-reference');
  return issues;
}

export function candidateReport() {
  // Scope is deliberately narrower than the platform template engine. Unknown
  // declarations need review, not a guessed "isolated" result.
  const template=key=>declaration.fields.find(f=>f.path.length===1 && f.path[0]===key)?.template;
  if(template('naccountClientId')!==null ||
     template('workerOrigin')!=='https://orch-{instance}-hub.{subdomain:runtime}.workers.dev' ||
     JSON.stringify(declaration.applicationSecrets)!=='["ORCH_ADMIN_TOKEN","ORCH_MASTER_SECRET"]')
    throw Error('review-required: preview declaration changed');
  function draft(instance,naccountClientId,secretAlias) {
    const workerOrigin=template('workerOrigin').replace('{instance}',instance).replace('{subdomain:runtime}','fixture');
    const {vars}=workerConfig(root,{workerName:`orch-${instance}-hub`,snapshotsBucket:`orch-${instance}-snapshots`,
      workerOrigin,naccountClientId});
    return {workerOrigin,origin:vars.ORCH_APP_ORIGIN,client:vars.NACCOUNT_CLIENT_ID,secretAlias};
  }
  const source=draft('source','synthetic-source','fixture-ref-a');
  const preview=draft('preview',source.client,source.secretAlias);
  source.callback=source.origin+'/auth/callback';
  preview.callback=preview.workerOrigin+'/auth/callback'; // proposed preview registration only
  return {scope:'synthetic-static-only',platform:'ce5a46fb',
    inherited:['naccountClientId (template=null)','applicationSecrets.ORCH_MASTER_SECRET (same reference)'],
    generated:['workerOrigin (instance template)'],
    issues:inspectPair(source,preview)};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    if(process.argv.length!==2) throw Error('no external input accepted');
    const report=candidateReport();
    console.log(JSON.stringify(report,null,2));
    process.exitCode=report.issues.length?2:0;
  } catch {console.error('review-required: unsupported input or candidate');process.exitCode=1;}
}
