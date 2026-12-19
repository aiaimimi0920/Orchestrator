// Public bindings only. Not called by the deployer. The caller must obtain
// registration from trusted preview enrollment, not from the draft itself.
export function previewBrowserVars(sourceVars, draft, registration) {
  function httpsHost(origin) {
    const url=URL.parse(origin);
    if(!url || url.protocol!=='https:' || url.origin!==origin || url.hostname.endsWith('.'))
      throw Error('invalid-browser-origin');
    return url.hostname;
  }
  const origin=draft?.browserOrigin, client=draft?.naccountClientId;
  if(httpsHost(sourceVars?.ORCH_APP_ORIGIN)===httpsHost(origin))
    throw Error('shared-browser-host');
  const validClient=id=>typeof id==='string' && /^[A-Za-z0-9_-]{1,160}$/.test(id);
  if(!validClient(sourceVars?.NACCOUNT_CLIENT_ID) || !validClient(client) || sourceVars.NACCOUNT_CLIENT_ID===client)
    throw Error('independent-client-required');
  if(registration?.clientId!==client || registration?.redirectUri!==`${origin}/auth/callback`)
    throw Error('preview-registration-mismatch');
  return {ORCH_APP_ORIGIN:origin,NACCOUNT_CLIENT_ID:client};
}
