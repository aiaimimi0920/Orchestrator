// Loopback fault injection only. The node is the sole client; neither the
// credentials nor the held frame leave memory or this disposable fixture.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,request} from 'node:http';
import {createRequire} from 'node:module';

const require=createRequire(new URL('../../../../.sba/package.json',import.meta.url));
const {WebSocket,WebSocketServer}=require('ws');

export async function relay(origin) {
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const server=createServer((req,res)=>{
    if(req.method!=='POST'||!['/mcp','/v1/pairing/complete'].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const pass=request(origin+req.url,{method:'POST',headers:{
      'content-type':'application/json',
      ...(req.headers.authorization?{authorization:req.headers.authorization}:{}),
    }},r=>{
      res.writeHead(r.statusCode,{'content-type':'application/json'});
      r.pipe(res);
    });
    pass.on('error',()=>res.destroy());
    req.pipe(pass);
  });
  const sockets=new WebSocketServer({server,path:'/v1/nodes/ws',perMessageDeflate:false});
  let active,hold=false,held,welcomes=0,offline=false;
  let lostExit=false,lostAck=false,exits=0,acks=0;
  const deliveries=new Map();
  sockets.on('connection',node=>{
    if(offline){node.terminate();return;}
    const hub=new WebSocket(origin.replace('http:','ws:')+'/v1/nodes/ws');
    const disconnect=()=>{node.terminate();hub.terminate();};
    active={disconnect,node};
    for(const socket of [hub,node]) {
      socket.on('error',disconnect);
      socket.once('close',disconnect);
    }
    node.on('message',bytes=>{
      const frame=JSON.parse(bytes);
      if(frame.type==='resident_host_exited') {
        exits++;
        if(lostExit){lostExit=false;return;}
      }
      if(hold && frame.type==='task_state_update' && frame.state==='succeeded') {
        hold=false;
        held={task:frame.task_id,release:()=>hub.send(bytes.toString())};
        return;
      }
      const send=()=>hub.send(bytes.toString());
      if(hub.readyState===WebSocket.CONNECTING) hub.once('open',send);
      else if(hub.readyState===WebSocket.OPEN) send();
    });
    hub.on('message',bytes=>{
      const frame=JSON.parse(bytes);
      if(frame.type==='resident_exit_recorded'){
        acks++;
        if(lostAck){lostAck=false;return;}
      }
      if(frame.type==='welcome') welcomes++;
      if(frame.type==='dispatch_task') {
        const id=frame.task.task_id;
        deliveries.set(id,(deliveries.get(id)||0)+1);
      }
      if(node.readyState===WebSocket.OPEN) node.send(bytes.toString());
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {
    origin:'http://127.0.0.1:'+server.address().port,
    holdReceipt(){assert.ok(!held && !hold);hold=true;},
    loseExitAndAck(){lostExit=true;lostAck=true;},
    exitCounts:()=>({exits,acks}),
    heldFor:id=>held?.task===id,
    release(){held.release();held=undefined;},
    send:frame=>active.node.send(JSON.stringify(frame)),
    count:id=>deliveries.get(id),
    disconnect(){active.disconnect();return welcomes;},
    goOffline(){offline=true;active.disconnect();return welcomes;},
    allowReconnect(){offline=false;},
    reconnected:n=>welcomes>n,
    close(){active?.disconnect();sockets.close();server.closeAllConnections();server.close();},
  };
}
