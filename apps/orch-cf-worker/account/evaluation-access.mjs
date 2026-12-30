import {error,json} from './identity.mjs';
import {readBoundedJson} from './bounded-body.mjs';

// Each grant names exact machines, projects and trusted Node installations. No
// shell, arbitrary script, environment, cloud management or other-client tasks.
export function evaluationTargets(code) {
  if(typeof code!=='string' || !/^eval\.\d{13}\.[\w-]{43}\./.test(code) || code.length>3563) return null;
  const rows=code.slice(63).split(';').map(v=>v.split('|'));
  if(rows.length>16 || !rows.every(row=>row.length===3 && /^[\w.-]{1,128}$/.test(row[0]) &&
    (row[1]==='Judge' || (row[1]==='build' && /^orch-(loom|cloud)-/.test(row[0]))) &&
    /^(?:\/usr\/(?:local\/)?bin\/node|C:[\\/](?:Program Files[\\/]nodejs|Users[\\/][\w-]+[\\/]scoop[\\/]apps[\\/]nodejs\d*[\\/]current)[\\/]node\.exe)$/i.test(row[2]))) return null;
  return rows;
}

function eligible(n,project) {
  const managed=n.node_id.startsWith('orch-loom-')?n.tags.includes('loom-managed-v1'):n.node_id.startsWith('orch-cloud-');
  return n.workspaces.some(w=>w.project_id===project && (managed || (project==='Judge' && w.is_primary_worktree)));
}

function submission(t,targets) {
  const p=t?.payload,a=p?.args;
  if(!targets.some(([node,project,exe])=>node===t?.pinned_node_id && project===t.project_id && exe===p?.command) ||
    p.kind!=='build_test' || !Array.isArray(a) || a.length<3 || a.length>6 || a[0]!=='task.mjs' ||
    typeof a[1]!=='string' || !/^[a-f0-9]{32}\.\d{1,4}\.\d{1,4}\.\d{13}\.[a-f0-9]{64}$/.test(a[1]) ||
    !a.slice(2).every(v=>typeof v==='string' && /^[\w-]{1,7000}$/.test(v))) return null;
  const safe={title:'Orch · isolated evaluation',project_id:t.project_id,pinned_node_id:t.pinned_node_id,
    affinity:'pin_local_only',requires_approval:true,max_retries:0,retry_on_disconnect:false,timeout_secs:7200,
    payload:{kind:'build_test',command:p.command,args:a,env:{}}};
  if(Object.keys(t).length!==Object.keys(safe).length || Object.keys(p).length!==4 || JSON.stringify(p.env)!=='{}' ||
    Object.keys(safe).some(k=>k!=='payload' && safe[k]!==t[k])) return null;
  return safe;
}

export async function evaluationApi(req,path,search,s,forward,track,control) {
  const denied=()=>error('未授权此评测操作。',403),post=req.method==='POST';
  const send=(target,body,query='')=>forward(new Request(new URL(target+query,req.url),body?{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{}),target);
  const task=/^\/v1\/tasks\/(task_[sw][a-f0-9]{32})(\/events|\/approve|\/cancel)?$/.exec(path);
  const watch=control && !post && task && !task[2] && search==='?wait=1';
  if(search && !watch && (post || task?.[2]!=='/events' || !/^\?after_seq=\d{1,16}&limit=64$/.test(search))) return denied();
  if(task && !s.tasks.includes(task[1])) return denied();
  if(!post) {
    if(task && (!task[2] || task[2]==='/events')) {
      const r=await send(path,null,search);
      if(watch && !await control('read')) return denied();
      if(control && !task[2] && r.ok && s.active.includes(task[1])) {
        const status=await r.json();
        if(['failed','cancelled','succeeded'].includes(status.state)) await control('settle',{task:task[1]});
        return json(status);
      }
      return r;
    }
    if(path!=='/v1/nodes') return denied();
    const r=await send(path);if(!r.ok) return r;
    const rows=[];
    for(const n of await r.json()) {
      const {node_id,online,tags,metrics,last_heartbeat_ms}=n;
      const workspaces=n.workspaces.filter(w=>s.targets.some(([id,p])=>id===node_id && p===w.project_id && eligible(n,p)))
        .map(({project_id,is_primary_worktree})=>({project_id,is_primary_worktree}));
      if(workspaces.length) rows.push({node_id,online,tags,metrics,last_heartbeat_ms,workspaces});
    }
    return json(rows);
  }
  const {value:v}=await readBoundedJson(req,AbortSignal.timeout(10000),32768);
  if(!v || typeof v!=='object' || Array.isArray(v)) return denied();
  if(task?.[2]==='/cancel') return send(path,{});
  if(task?.[2]==='/approve' && v.approved===true) {
    if(control) {
      if(s.active.length>=s.limit) for(const id of s.active) {
        const r=await send('/v1/tasks/'+id);
        if(r.ok && ['failed','cancelled','succeeded'].includes((await r.json()).state)) await control('settle',{task:id});
      }
      if(!await control('approve',{task:task[1]})) return error('评测并发已满。',429);
    }
    return send(path,{approved:true});
  }
  if(path!=='/v1/task-submissions' || typeof v.key!=='string' || !/^[a-f0-9]{32}$/.test(v.key)) return denied();
  const input={key:v.key,action:v.action};
  if(v.action==='submit') {
    const t=submission(v.task,s.targets);if(!t) return denied();
    if(!control && s.tasks.length>=64) return error('本次评测授权任务已满。',429);
    if(control && !/^[a-f0-9]{32}\.0\.1\./.test(t.payload.args[1])) return denied();
    if(control) t.payload.args.push('scope:'+s.project);
    const nodes=await send('/v1/nodes');if(!nodes.ok) return nodes;
    if(!(await nodes.json()).some(n=>n.node_id===t.pinned_node_id && n.online &&
      Math.abs(Date.now()-n.last_heartbeat_ms)<=60000 && eligible(n,t.project_id))) return denied();
    input.task=t;
  } else if(v.action!=='lookup') return denied();
  const r=await send(path,input);if(!r.ok) return r;
  const receipt=await r.json(),id=receipt.task?.task_id;
  if(!/^task_[sw][a-f0-9]{32}$/.test(id)) return denied();
  if(input.task && receipt.created===true) {
    if(!await track([id])) return error('已提交，请在网页核对任务。',409);
  } else if(!s.tasks.includes(id)) return denied();
  return json(receipt,r.status);
}
