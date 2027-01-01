'use strict';
const {DatabaseSync}=require('node:sqlite');
const {lstatSync}=require('node:fs');
const {join}=require('node:path');
const {sha,check}=require('./io.cjs');

const terminal=new Set(['done','blocked','expired']);
function store(folder,record,readOnly=false) {
  const file=join(folder,'finish.sqlite');
  const binding=sha(JSON.stringify(record));
  for(const suffix of ['', '-journal', '-wal', '-shm']) {
    const st=lstatSync(file+suffix,{throwIfNoEntry:false});
    if(!st && !suffix && readOnly) return null;
    check(!st || (st.isFile() && st.nlink===1),'invalid_worker_state');
  }
  const db=new DatabaseSync(file,{readOnly});
  try {
    db.exec('PRAGMA busy_timeout=1000');
    if(!readOnly) {
      db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS finish (
          id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL,
          owner TEXT NOT NULL DEFAULT '', lease INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'queued', reason TEXT,
          attempt TEXT, intent INTEGER NOT NULL DEFAULT 0 CHECK(intent IN (0,1))
        ) STRICT`);
      db.prepare('INSERT OR IGNORE INTO finish (id,binding) VALUES (1,?)').run(binding);
      db.exec('COMMIT');
    } else if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='finish'").get()) {
      db.close();
      return null;
    }
    const get=()=>{
      const row=db.prepare('SELECT * FROM finish WHERE id=1').get();
      check(row?.binding===binding,'invalid_worker_state');
      return row;
    };
    // SQLite serializes contenders and rolls back a killed writer. Every write
    // after acquisition is fenced by the nonce and the unexpired lease.
    const acquire=(owner,ttl)=>{
      const now=Date.now();
      return !!db.prepare(`UPDATE finish SET owner=?, lease=? WHERE id=1 AND binding=?
        AND lease<=? AND state NOT IN ('done','blocked','expired')`).run(owner,now+ttl,binding,now).changes;
    };
    const write=(set,owner,...args)=>!!db.prepare(`UPDATE finish SET ${set} WHERE id=1 AND binding=? AND owner=? AND lease>?`)
      .run(...args,binding,owner,Date.now()).changes;
    return {get,acquire,close:()=>db.close(),
      renew:(owner,ttl)=>write('lease=?',owner,Date.now()+ttl),
      update:(owner,state,reason)=>write('state=?, reason=?',owner,state,reason),
      publish:(owner,attempt)=>write('attempt=?',owner,attempt),
      intent:owner=>!!db.prepare(`UPDATE finish SET intent=1, state='observing', reason='standby_unconfirmed'
        WHERE id=1 AND binding=? AND owner=? AND lease>? AND intent=0 AND attempt IS NOT NULL`)
        .run(binding,owner,Date.now()).changes,
      release:owner=>write("owner='', lease=0",owner)};
  } catch(e) {db.close();throw e;}
}
module.exports={store,terminal};
