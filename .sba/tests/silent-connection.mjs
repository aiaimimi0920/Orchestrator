import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {once} from 'node:events';
import {get} from 'node:http';

// Wrangler's loopback proxy can delay TCP EOF after the complete close
// handshake. Test the first frame and its deadline, not the proxy's FIN.
export async function silentConnection(target) {
  const url=new URL(target);
  assert.equal(url.origin,'http://127.0.0.1:4896');
  const key=randomBytes(16).toString('base64');
  const req=get(url,{headers:{
    Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Key':key,'Sec-WebSocket-Version':'13',
  }});
  const started=performance.now();
  const [response,socket,head]=await once(req,'upgrade',{signal:AbortSignal.timeout(5000)})
    .catch(e=>{req.destroy();throw e;});
  const receipt=(async()=>{
    assert.equal(response.statusCode,101);
    const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    assert.equal(response.headers['sec-websocket-accept'],accept);
    let frame=head;
    const signal=AbortSignal.timeout(17000);
    while(frame.length<2 || frame.length<2+frame[1]) {
      const [bytes]=await once(socket,'data',{signal});
      frame=Buffer.concat([frame,bytes]);
      assert.ok(frame.length<=127);
    }
    assert.equal(frame[0],0x88);
    assert.ok(frame[1]>=2 && frame[1]<=125);
    assert.equal(frame.readUInt16BE(2),4000);
    assert.equal(frame.subarray(4).toString(),'authentication timeout');
    assert.ok(performance.now()-started>=9000,'reaped before authentication deadline');
    const mask=randomBytes(4);
    socket.end(Buffer.concat([Buffer.from([0x88,0x82]),mask,Buffer.from([frame[2]^mask[0],frame[3]^mask[1]])]));
  })();
  receipt.catch(()=>{});
  return {receipt,close:()=>socket.destroy()};
}
