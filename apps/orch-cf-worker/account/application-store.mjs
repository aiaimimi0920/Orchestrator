// One object per workspace and identity realm. A fresh offer cannot rotate a
// live credential, even if an old browser tab replays its confirmation.
export async function applicationStore(storage,action,a) {
  return storage.transaction(async tx=>{
    const now=Date.now(),index=await tx.get('index')??{};
    if(action==='list') return Object.values(index).filter(v=>v.enabled || v.until>now);
    const project=a.project,k='app:'+project,s=await tx.get(k);
    if(action==='offer') {
      for(const [id,row] of Object.entries(index)) if(!row.enabled && row.until<=now){delete index[id];await tx.delete('app:'+id);}
      if(s?.key || s?.until>now || a.until<=now || (Object.keys(index).length>=32 && !index[project])) return false;
      index[project]={project,targets:a.targets,limit:a.limit,until:a.until,revision:a.revision,enabled:false};
      await tx.put('index',index);await tx.put(k,a);return true;
    }
    if(!s) return null;
    if(action==='publisher') return {revision:s.revision,key:s.key};
    if(action==='remove') {
      if(a.revision!==s.revision) return false;
      delete index[project];await tx.put('index',index);await tx.delete(k);return true;
    }
    if(['consume','range','finish'].includes(action)) {
      if(!s.key || a.revision!==s.revision) return false;
      const blobs=await tx.get('blobs')??{};
      if(!(blobs[a.name]>now)) return false;
      const transfer='transfer:'+a.name,lock=await tx.get(transfer);
      if(lock && lock.id!==a.id) return false;
      if(action==='range') {
        if((lock?.attempts??0)>=6) return false;
        await tx.put(transfer,{id:a.id,attempts:(lock?.attempts??0)+1});return true;
      }
      if(action==='finish' && !lock) return false;
      blobs[a.name]=now;await tx.put('blobs',blobs);await tx.setAlarm(Math.min(...Object.values(blobs))+5000);return true;
    }
    if(action==='exchange') {
      if(s.key || s.until<=now || s.until!==a.until || s.limit!==a.limit || s.challenge!==a.challenge ||
        s.targets.map(t=>t.join('|')).join(';')!==a.targets) return null;
      s.key=a.key;s.tasks=[];s.active=[];s.created=now;
      index[project].enabled=true;await tx.put('index',index);
    } else {
      if(!s.key || a.key!==s.key) return null;
      if(action==='read') return s;
      if(action==='track') {
        if(s.tasks.length>=512) {
          const i=s.tasks.findIndex(id=>!s.active.includes(id));
          if(i<0) return false;
          s.tasks.splice(i,1);
        }
        if(!s.tasks.includes(a.task)) s.tasks.push(a.task);
      } else if(action==='approve') {
        if(!s.tasks.includes(a.task)) return false;
        if(!s.active.includes(a.task)) {
          if(s.active.length>=s.limit) return false;
          s.active.push(a.task);
        }
      } else if(action==='settle') {
        s.active=s.active.filter(id=>id!==a.task);
      } else if(action==='cache' || action==='lookup') {
        const blobs=await tx.get('blobs')??{};
        if(action==='lookup') return blobs[a.name]>now;
        if(blobs[a.name]) return false;
        if(Object.keys(blobs).filter(n=>n.startsWith('compiled/')).length>=64) return false;
        blobs[a.name]=now+86400000;
        await tx.put('blobs',blobs);await tx.setAlarm(Math.min(...Object.values(blobs))+5000);
      } else if(action==='object') {
        const blobs=await tx.get('blobs')??{};
        if(Object.keys(blobs).filter(n=>n.startsWith('evaluation/')).length>=64 || blobs[a.name]) return false;
        blobs[a.name]=now+1800000;
        await tx.put('blobs',blobs);await tx.setAlarm(Math.min(...Object.values(blobs))+5000);
      } else return false;
    }
    await tx.put(k,s);return s;
  });
}

export async function cleanObjects(storage,bucket,blobs) {
  const expired=Object.keys(blobs).filter(k=>blobs[k]+5000<=Date.now());
  if(expired.length) await bucket.delete(expired);
  await storage.transaction(async tx=>{
    const current=await tx.get('blobs')??{};
    for(const name of expired) {
      delete current[name];
      if(name.startsWith('evaluation/')) await tx.delete('transfer:'+name);
    }
    await tx.put('blobs',current);
    if(Object.keys(current).length) await tx.setAlarm(Math.min(...Object.values(current))+5000);
  });
}
