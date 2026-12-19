const eventPageSize=64, eventMaxChars=256*1024, eventMaxRows=512;
let eventTask=null, lastEventSeq=0, eventSelection=0, eventFlight=null;
let eventLines=[], eventChars=0, eventTrimmed=false;
function selectEventTask(id) {
  if (eventTask===id) return;
  eventFlight?.controller.abort(); eventFlight=null;
  eventTask=id; lastEventSeq=0; eventSelection++;
  eventLines=[]; eventChars=0; eventTrimmed=false;
  text('events-log','暂无日志输出'); text('log-status','');
}
function loadEvents(id) {
  selectEventTask(id);
  if(eventFlight) return eventFlight.promise;
  const controller=new AbortController();
  const generation=eventSelection;
  const promise=readEventTail(id,generation,controller.signal).finally(()=>{
    if(generation===eventSelection) eventFlight=null;
  });
  eventFlight={controller,promise};
  return promise;
}
function readingHistory(box) {
  return lastEventSeq && box.scrollHeight-box.scrollTop-box.clientHeight>=24;
}
async function readEventTail(id,generation,signal) {
  try {
    const box=$('events-log');
    const pause=()=>text('log-status','已暂停跟随，滚到底部后刷新可查看最新日志');
    if(readingHistory(box)) return pause();
    let earlier=false;
    const rows=await request(`${endpoint(id)}/events?after_seq=${lastEventSeq}&limit=${eventPageSize}&tail=1`,{
      signal,onHeaders:headers=>{earlier=headers?.get('X-Orch-Events-Earlier')==='true';}
    });
    if (generation!==eventSelection) return;
    if(readingHistory(box)) return pause();
    if(!Array.isArray(rows)) throw Error('日志页格式错误');
    let cursor=lastEventSeq;
    for(const e of rows) {
      if(e?.task_id!==id || !Number.isSafeInteger(e.seq) || e.seq<=cursor ||
          typeof e.message!=='string' || typeof e.stream!=='string') throw Error('日志任务或序号不匹配');
      cursor=e.seq;
    }
    if(rows.length) {
      // Do not splice two non-contiguous tails into an apparently complete log.
      if(earlier || rows.length>eventPageSize) {
        eventLines=[]; eventChars=0; eventTrimmed=true;
      }
      const tail=rows.length>eventPageSize?rows.slice(-eventPageSize):rows;
      for(const row of tail) {
        let line=`[#${row.seq} ${row.stream}] ${row.message}`;
        if(line.length>=eventMaxChars) {
          line=line.slice(0,eventMaxChars-32)+'…（单条已截断）'; eventTrimmed=true;
        }
        eventLines.push(line); eventChars+=line.length+1;
      }
      let drop=0;
      while(eventLines.length-drop>eventMaxRows || eventChars>eventMaxChars) {
        eventChars-=eventLines[drop++].length+1; eventTrimmed=true;
      }
      if(drop) eventLines.splice(0,drop);
      box.textContent=eventLines.join('\n');
      lastEventSeq=cursor;
      box.scrollTop=box.scrollHeight;
    }
    const note=eventTrimmed?'仅显示最近日志，部分内容已省略 · ':'';
    text('log-status',lastEventSeq?`${note}已读至 #${lastEventSeq}`:'暂无事件');
  } catch(e) {
    if (generation!==eventSelection || e?.name==='AbortError') return;
    if ([401,403].includes(e.status)) throw e;
    text('log-status',`日志未更新：${e.message}`);
  }
}
