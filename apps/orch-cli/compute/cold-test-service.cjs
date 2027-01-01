// Child-process fixture: fail after dispatch, as if the provider reply were lost.
'use strict';
const {createServer}=require('node:http');
const {createColdService}=require('./cold-service.cjs');
process.once('message',policy=>{
  const server=createServer(createColdService(policy,{
    async inspect({instance}) {return {instance,state:'paused',revision:'r1',startCents:3,operation:'old'};},
    async start() {process.send('start');throw Error('lost reply');}
  }));
  server.listen(0,'127.0.0.1',()=>process.send('http://127.0.0.1:'+server.address().port));
  process.once('disconnect',()=>{server.close();server.closeAllConnections();});
});
