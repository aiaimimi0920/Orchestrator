// A declared length is only an early rejection hint. Bound the decoded
// stream too, including chunked responses from the identity provider.
const fatalUtf8=new TextDecoder('utf-8',{fatal:true});

export async function readBoundedJson(req,signal,limit) {
  const {data,status}=await readBoundedBytes(req,signal,limit,true);
  if(status) return {status};
  try {return {value:JSON.parse(fatalUtf8.decode(data))};}
  catch {return {status:400};}
}

export async function readBoundedBytes(req,signal,limit,requireJson=false) {
  const length=req.headers.get('Content-Length');
  if(length!==null && (!/^\d+$/.test(length) || Number(length)>limit)) return {status:413};
  if(requireJson && !/^application\/json(?:\s*;.*)?$/i.test(req.headers.get('Content-Type')||'')) return {status:415};
  if(!req.body) return {status:400};
  const reader=req.body.getReader();
  let data=new Uint8Array(length!==null?Math.min(Number(length),65536):0),size=0;
  // Cancellation is best-effort cleanup; a stalled producer cannot extend
  // the deadline by withholding its cancellation acknowledgement.
  const abort=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',abort,{once:true});
  try {
    for(;;) {
      signal.throwIfAborted();
      const {value,done}=await reader.read();
      signal.throwIfAborted();
      if(done) return {data:data.subarray(0,size)};
      const next=size+value.byteLength;
      if(next>limit) {abort();return {status:413};}
      if(next>data.length) {
        const larger=new Uint8Array(Math.min(limit,Math.max(next,1024,data.length*2)));
        larger.set(data);data=larger;
      }
      data.set(value,size);size=next;
    }
  } finally {signal.removeEventListener('abort',abort);reader.releaseLock();}
}

// Neither a 202 nor a partial 206 confirms success. Drop unread responses
// on header rejection without logging credentials or upstream error bodies.
export async function confirmedJson(response,signal,limit) {
  try {
    if(response.status!==200) return null;
    const {value}=await readBoundedJson(response,signal,limit);
    return value && typeof value==='object' && !Array.isArray(value)?value:null;
  } finally {
    if(!response.bodyUsed) void response.body?.cancel().catch(()=>{});
  }
}
