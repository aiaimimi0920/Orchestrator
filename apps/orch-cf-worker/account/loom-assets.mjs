const release=typeof __ORCH_LOOM_ASSET__==='object'?__ORCH_LOOM_ASSET__:null;

export async function packageResponse(req,assets,pin=release) {
  const url=new URL(req.url);
  const manifest=url.pathname==='/orch-packages/windows-x86_64.json';
  if(!pin || url.search || req.method!=='GET' || (!manifest && url.pathname!=='/orch-packages/'+pin.name))
    return new Response(null,{status:404});
  const headers=new Headers({'X-Content-Type-Options':'nosniff','Content-Type':manifest?'application/json':'application/octet-stream',
    'Cache-Control':manifest?'no-store':'public, max-age=31536000, immutable, no-transform'});
  const range=req.headers.get('Range');
  let start=0,end=pin.size-1;
  if(!manifest) {
    headers.set('Accept-Ranges','bytes');
    if(range!==null) {
      const match=/^bytes=(\d{1,10})-(\d{0,10})$/.exec(range);
      start=Number(match?.[1]);
      if(match?.[2]) end=Math.min(end,Number(match[2]));
      if(!match || start>end) return new Response(null,{status:416,headers:{'Content-Range':`bytes */${pin.size}`}});
      headers.set('Content-Range',`bytes ${start}-${end}/${pin.size}`);
    }
  }
  // Never forward a caller's authentication, conditional headers or arbitrary asset path.
  const partial=!manifest && range!==null;
  const result=await assets.fetch(new Request(url,{headers:{'Accept-Encoding':'identity',...(partial?{Range:`bytes=${start}-${end}`}:{})}}));
  if(partial && result.status===206 && result.headers.get('Content-Range')===headers.get('Content-Range'))
    return new Response(result.body,{status:206,headers});
  if(result.status!==200 || /^text\/html/i.test(result.headers.get('content-type')??'')) return new Response(null,{status:404});
  if(manifest || range===null) return new Response(result.body,{headers});
  const bytes=await result.arrayBuffer();
  if(bytes.byteLength!==pin.size) return new Response(null,{status:502});
  return new Response(new Uint8Array(bytes,start,end-start+1),{status:206,headers});
}
