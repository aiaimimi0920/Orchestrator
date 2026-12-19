// A snapshot restored under a different DO ID or master key must not serve
// plaintext task rows before the first attempted credential decryption.
// The proof uses a separate HMAC domain, never the derived vault key itself.
export async function verifyWorkspaceBinding(storage,workspace,key,restorePolicy) {
  if(restorePolicy!==undefined && restorePolicy!=='bound-only') return false;
  const sql=storage.sql;
  const objects=sql.exec("SELECT type,name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'").toArray();
  const names=new Set(objects.filter(row=>row.type==='table').map(row=>row.name));
  const message=new TextEncoder().encode('orch.account.binding.v1:'+workspace);
  if(names.has('orch_workspace_binding')) {
    // Rust initializes absent tables. Do not silently replace missing data
    // with an empty table merely because the identity marker survived.
    const required=['tasks','nodes','accounts','task_deps','task_events','pairing_codes','lease_audit'];
    if(restorePolicy==='bound-only') required.push('mcp_clients','task_failure_reviews','node_sessions','orch_loom_registry','orch_loom_catalog','task_submissions','workflow_submissions');
    if(!required.every(name=>names.has(name))) return false;
    const records=sql.exec('SELECT version, proof FROM orch_workspace_binding LIMIT 2').toArray();
    if(records.length!==1 || records[0].version!==1) return false;
    const proof=records[0].proof;
    if(!(proof instanceof ArrayBuffer) || proof.byteLength!==32 ||
        !await crypto.subtle.verify('HMAC',key,proof,message)) return false;
    if(!names.has('task_submissions') && sql.exec("SELECT 1 FROM tasks WHERE task_id GLOB 'task_s*' LIMIT 1").toArray().length) return false;
    if(!names.has('workflow_submissions') && sql.exec("SELECT 1 FROM tasks WHERE task_id GLOB 'task_w*' LIMIT 1").toArray().length) return false;
    if(restorePolicy==='bound-only') {
      // Check the frozen data before Rust initializes anything. Old archives
      // have v1 only; after upgrade v2 also recognizes scoped MCP keys.
      const views=new Set(objects.filter(row=>row.type==='view').map(row=>row.name));
      const view=views.has('orch_incomplete_workflows_v2') ? 'orch_incomplete_workflows_v2' : 'orch_incomplete_workflows_v1';
      if(!views.has(view) || sql.exec('SELECT broken FROM '+view+' LIMIT 1').toArray().length) return false;
      if(sql.exec("SELECT 1 FROM task_submissions s LEFT JOIN tasks t ON s.task_id=t.task_id "+
        "WHERE t.task_id IS NULL OR s.task_id NOT GLOB 'task_s*' "+
        "OR length(s.submission_key) NOT IN (32,64) OR instr(s.submission_key,char(0)) OR s.submission_key GLOB '*[^0-9a-f]*' "+
        "OR length(s.request_digest)<>64 OR instr(s.request_digest,char(0)) OR s.request_digest GLOB '*[^0-9a-f]*' "+
        "UNION ALL SELECT 1 FROM tasks t LEFT JOIN task_submissions s ON t.task_id=s.task_id "+
        "WHERE t.task_id GLOB 'task_s*' AND s.task_id IS NULL LIMIT 1").toArray().length) return false;
    }
    // Both tables used to be lazy. Once a device has enrolled they must
    // exist: recreating the ACL would discard an explicit withdrawal.
    if(names.has('orch_loom_registry') && (!names.has('orch_loom_catalog_access') || !names.has('orch_loom_receipt')) &&
        sql.exec('SELECT 1 FROM orch_loom_registry LIMIT 1').toArray().length) return false;
    return true;
  }
  // Only a pristine namespace may be provisioned. Never adopt pre-binding
  // data with a key supplied at startup, even outside a recovery rehearsal.
  if(restorePolicy==='bound-only' || objects.length) return false;
  const proof=await crypto.subtle.sign('HMAC',key,message);
  storage.transactionSync(()=>{
    sql.exec('CREATE TABLE orch_workspace_binding (version INTEGER PRIMARY KEY CHECK(version=1), proof BLOB NOT NULL)');
    sql.exec('INSERT INTO orch_workspace_binding(version,proof) VALUES(1,?)',proof);
  });
  return true;
}
