// Reference seam for a daemon-owned signer, not an enrollment or authorization API.
// Caller supplies the confirmed registration context and a trusted installation-local host ID.
// Only the local host is in scope; no machinery here grants access or transmits data.
import {createHash} from 'node:crypto';
import {normalizeLoomCatalog} from '../../apps/orch-cf-worker/account/loom-registry.mjs';

export async function prepareLocalPublication({origin,workspace,loomId,bindingVersion,enrollmentGeneration},
    {localHostId,catalogRevision,publishedAtMs,hierarchy}, {publicKey,signBytes}) {
  if(!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)||new URL(origin).origin!==origin ||
      !/^[a-f0-9]{64}$/.test(workspace)||
      ![bindingVersion,enrollmentGeneration,catalogRevision,publishedAtMs].every(n=>Number.isSafeInteger(n)&&n>0))
    throw Error('invalid local publication scope');
  const key=Buffer.from(publicKey,'base64');
  if(key.length!==32||key.toString('base64')!==publicKey||
      `loom-${createHash('sha256').update(key).digest('hex')}`!==loomId) throw Error('installation key mismatch');
  if(hierarchy?.schemaVersion!==3||hierarchy.model!=='host_to_apps'||!Array.isArray(hierarchy.hosts))
    throw Error('invalid Loom hierarchy');
  const hosts=hierarchy.hosts.filter(h=>h?.isLocal===true);
  if(hosts.length!==1||hosts[0].identityScope!=='loom_installation'||hosts[0].hostId!==localHostId||
      hierarchy.hosts.filter(h=>h?.hostId===localHostId).length!==1) throw Error('ambiguous installation host');
  const catalog=normalizeLoomCatalog(loomId,{model:hierarchy.model,schemaVersion:3,hosts,catalogRevision,publishedAtMs});
  if(!catalog) throw Error('invalid local host projection');
  const bytes=Buffer.from(JSON.stringify(['loom.catalog.publish.v1',origin,workspace,loomId,bindingVersion,enrollmentGeneration,catalog]));
  const signature=Buffer.from(await signBytes(bytes));
  if(signature.length!==64) throw Error('invalid installation signature');
  return Object.freeze({path:`/w/${workspace}/v1/looms/${loomId}/publish`,method:'PUT',
    body:JSON.stringify({bindingVersion,enrollmentGeneration,catalog,publicKey,signature:signature.toString('base64')}),
    submissionDigest:createHash('sha256').update(bytes).digest('base64url')});
}
