'use strict';

const net=require('node:net');
const scheduler=require('./scheduler.cjs');
const {check}=require('./io.cjs');

function decode(onReceipt) {
  let pending=Buffer.alloc(0);
  return data=>{
    pending=Buffer.concat([pending,data]);
    while(pending.length>=4) {
      const length=pending.readUInt32LE();
      check(length>0 && length<=4096,'invalid length');
      if(pending.length<length+4) return;
      const msg=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(pending.subarray(4,4+length)));
      if(msg?.edgeProtocol===2 && Object.keys(msg).length===1) {
        onReceipt(msg);pending=pending.subarray(length+4);continue;
      }
      const uuid=v=>typeof v==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
      const reason=msg?.accepted===false && ['not_loaded','busy','draft','controls','duplicate','frozen'].includes(msg.reason);
      check(typeof msg?.accepted==='boolean' && uuid(msg.nonce) && uuid(msg.thread) && Object.keys(msg).length===(reason?4:3),'invalid receipt');
      onReceipt(msg);pending=pending.subarray(length+4);
    }
  };
}
function frame(event) {
  const data=Buffer.from(JSON.stringify(event)),header=Buffer.alloc(4);
  check(data.length<=32768,'invalid event');header.writeUInt32LE(data.length);
  return Buffer.concat([header,data]);
}
async function main() {
  const socket=net.createConnection(await scheduler.address(scheduler.home()));
  // Buffer identification before stdin can forward the extension's hello.
  scheduler.send(socket,{op:'edge'});
  socket.once('close',()=>process.exit(0));
  const receive=decode(msg=>scheduler.send(socket,msg));
  process.stdin.on('data',data=>{try {receive(data);} catch {socket.destroy();}});
  process.stdin.once('end',()=>socket.destroy());
  process.stdout.on('error',()=>socket.destroy());
  scheduler.lines(socket,event=>{
    check(['antigravity_remote','muse_vm'].includes(event.provider),'invalid provider');
    process.stdout.write(frame(event));
  });
}
if(require.main===module) main().catch(()=>{process.exitCode=1;});
module.exports={decode,frame};
