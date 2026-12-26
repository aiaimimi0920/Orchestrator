// Opt-in public transport test. Never expose the fixture's UI, fake login,
// pairing, owner routes, arbitrary paths, cookies or authorization headers.
import {createServer,request} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {isAbsolute} from 'node:path';

export async function recoveryTunnel(exe,port,base,assets) {
  if(!isAbsolute(exe) || !/^\/w\/[a-f0-9]{64}$/.test(base)) throw Error('Invalid fixture inputs');
  const allowed=new Set(['/orch-node-'+assets.node,'/orch-launch-'+assets.bootstrap]);
  const forward={hostname:'127.0.0.1',port,agent:false};
  const sockets=new Set();
  let budget=512;
  const authorized=req=>origin && req.headers.host===new URL(origin).host && --budget>=0;
  const server=createServer({requestTimeout:20000},(req,res)=>{
    if(!authorized(req)) return res.writeHead(404).end();
    const file=req.method==='GET' && allowed.has(req.url);
    const control=req.method==='POST' && req.url===base+'/v1/cloud-control';
    if(!file && !control) return res.writeHead(404).end();
    const headers=control?{'Content-Type':'application/json'}:{};
    const proxy=request({...forward,path:req.url,method:req.method,headers},reply=>{
      res.writeHead(reply.statusCode,{'Cache-Control':'no-store','Content-Type':file?'application/octet-stream':'application/json'});
      reply.on('error',()=>res.destroy()).pipe(res);
    });
    proxy.on('error',()=>res.destroy());
    req.on('error',()=>proxy.destroy());
    if(file) proxy.end();else req.pipe(proxy);
  });
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  server.on('upgrade',(req,socket,head)=>{
    socket.on('error',()=>socket.destroy());
    if(!authorized(req) || req.url!==base+'/v1/nodes/ws' || req.method!=='GET' || req.headers.upgrade?.toLowerCase()!=='websocket' ||
      !/^[a-zA-Z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'])) return socket.destroy();
    const proxy=request({...forward,path:req.url,headers:{Connection:'Upgrade',Upgrade:'websocket',
      'Sec-WebSocket-Version':'13','Sec-WebSocket-Key':req.headers['sec-websocket-key']}});
    proxy.on('error',()=>socket.destroy()).on('response',r=>{r.resume();socket.destroy();});
    socket.once('close',()=>proxy.destroy());
    proxy.on('upgrade',(response,peer,bytes)=>{
      peer.on('error',()=>socket.destroy()).once('close',()=>socket.destroy());
      socket.once('close',()=>peer.destroy());
      if(socket.destroyed) return peer.destroy();
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${response.headers['sec-websocket-accept']}\r\n\r\n`);
      if(bytes.length) socket.write(bytes);
      if(head.length) peer.write(head);
      socket.pipe(peer).pipe(socket);
    });
    proxy.end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const child=spawn(exe,['tunnel','--no-autoupdate','--protocol','quic','--url','http://127.0.0.1:'+server.address().port],
    {windowsHide:true,stdio:['ignore','ignore','pipe']});
  let origin='',failed=false,last='no hostname',connected=false;
  child.on('error',()=>{failed=true;});
  child.stderr.on('data',data=>{
    origin ||= data.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/)?.[0];
    connected ||= data.toString().includes('Registered tunnel connection');
  });
  const close=async()=>{
    server.close();for(const s of sockets) s.destroy();
    if(child.pid && child.exitCode===null && child.signalCode===null) {
      const done=once(child,'exit');child.kill();await done;
    }
  };
  try {
    const end=Date.now()+180000;
    while(!failed && child.exitCode===null && Date.now()<end) {
      if(origin && connected) {
        const check=async path=>{
          const r=await fetch(origin+path,{redirect:'error',signal:AbortSignal.timeout(15000)});
          await r.body?.cancel();return r.status;
        };
        last=await check('/orch-launch-'+assets.bootstrap).catch(e=>e.cause?.code||e.name);
        if(last===200) {
          for(const path of ['/','/v1/tasks','/auth/login',base+'/mcp','/v1/cloud-control'])
            if(await check(path)!==404) throw Error('Unexpected public route');
          console.log('PASS restricted public fixture: UI, auth, tasks, MCP and owner control blocked');
          return {origin,close};
        }
      }
      await delay(3000);
    }
    throw Error(`Public tunnel unavailable (connected=${connected}, probe=${last}, exit=${child.exitCode})`);
  } catch(e) {await close();throw e;}
}
