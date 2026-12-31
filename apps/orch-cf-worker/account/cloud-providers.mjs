// Optional private operator integrations. Never forward owner headers, tokens,
// commands, user-supplied destinations or a provider browser session.
const providers={
  codex_cloud:{binding:'ORCH_CODEX_RESUME',target:'environment'},
  antigravity_remote:{binding:'ORCH_ANTIGRAVITY_RESUME',target:'project'},
  muse_vm:{binding:'ORCH_MUSE_RESUME',target:'vm'},
};

export function cloudIdentity(id) {
  const match=/^orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79})$/.exec(id);
  if(!match || (match[1]==='antigravity_remote' && match[2].toLowerCase()==='outside-of-project')) return null;
  return {provider:match[1],name:match[2]};
}

export function resumeAdapter(env,workspace,id) {
  const identity=cloudIdentity(id);
  if(!identity) return null;
  const {provider,name}=identity;
  const {binding,target}=providers[provider],service=env[binding];
  if(!service || typeof service.fetch!=='function') return null;
  return async requestId=>{
    const req=new Request('https://orch-resume.internal/v1/resume',{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json','Idempotency-Key':requestId},
      body:JSON.stringify({workspace,node_id:id,provider,[target]:name}),
    });
    const res=await service.fetch(req);
    await res.body?.cancel();
    if(res.status===410) return 'reclaimed';
    if([401,403].includes(res.status)) return 'reauth';
    if(res.status===202 || res.status===204) return 'waking';
    return 'unknown';
  };
}
