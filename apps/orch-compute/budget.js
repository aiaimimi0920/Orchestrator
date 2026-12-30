import { setTimeout as wait } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
export function decide(p, vm, now, need, busy) {
  const expired =
    now >= p.expires ||
    !p.statement ||
    p.needsReceipt ||
    now >= p.statement.validUntil ||
    p.statement.billedMicros > p.spent ||
    p.statement.balanceMicros === 0;
  if (vm.phase === 'pending' || vm.phase === 'unknown') return null;
  if (vm.phase === 'running')
    return p.paused ||
      expired ||
      now >= vm.stopAt ||
      (!need && !busy && now - vm.lastBusy >= p.idleSeconds * 1000)
      ? 'stop'
      : null;
  return !p.paused &&
    vm.phase === 'stopped' &&
    !busy &&
    need &&
    !expired &&
    now + vm.maxSeconds * 1000 <= p.expires &&
    now + vm.maxSeconds * 1000 <= p.statement.validUntil &&
    p.spent - p.statement.reservedAt + vm.reserveMicros <= p.statement.balanceMicros &&
    p.spent + vm.reserveMicros <= Math.min(p.budgetMicros, p.creditMicros)
    ? 'start'
    : null;
}

// One owner-controlled ledger per VM. The provider callback and billing statement
// are supplied by the operator, not the workload. Never infer a refund from a stop.
export function guard(path, spec, call) {
  const { node, instanceId, maxSeconds, reserveMicros } = spec;
  const positive = (n) => Number.isSafeInteger(n) && n > 0;
  if (
    !node.startsWith('orch-cloud-') ||
    !/^\d+$/.test(instanceId) ||
    !positive(maxSeconds) ||
    maxSeconds > 86400 ||
    !positive(reserveMicros)
  )
    throw Error('invalid VM');
  const db = new DatabaseSync(path);
  db.exec(
    'PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS vm (id INTEGER PRIMARY KEY,rev INTEGER,data TEXT)',
  );
  db.prepare('INSERT OR IGNORE INTO vm VALUES(1,1,?)').run(
    JSON.stringify({ node, instanceId, phase: 'stopped', spent: 0 }),
  );
  function read() {
    const row = db.prepare('SELECT * FROM vm WHERE id=1').get();
    const state = JSON.parse(row.data);
    if (
      state.node !== node ||
      state.instanceId !== instanceId ||
      !Number.isSafeInteger(state.spent) ||
      state.spent < 0
    )
      throw Error('ledger mismatch');
    return { ...state, rev: row.rev };
  }
  function save({ rev, ...state }) {
    if (!db.prepare('UPDATE vm SET data=?,rev=rev+1 WHERE rev=?').run(JSON.stringify(state), rev).changes)
      throw Error('ledger conflict');
    return { ...state, rev: rev + 1 };
  }
  // A settled local decision is synchronous. An outstanding provider operation
  // must not admit new work or block scheduling on unrelated nodes.
  function reconcile(policy, need, busy, now = Date.now()) {
    let state = read();
    const s = policy.statement;
    const valid =
      [
        policy.expires,
        policy.creditMicros,
        policy.budgetMicros,
        policy.idleSeconds,
        s?.validUntil,
        s?.balanceMicros,
      ].every(positive) &&
      [s?.reservedAt, s?.billedMicros].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= state.spent) &&
      Number.isSafeInteger(state.spent + reserveMicros);
    if (state.phase === 'running' && (need || busy)) state = save({ ...state, lastBusy: now });
    const action = decide(
      { ...policy, paused: !valid || policy.paused || policy.enabled !== true, spent: state.spent },
      { ...state, maxSeconds, reserveMicros },
      now,
      need === true,
      busy,
    );
    if (!action) return state;
    const start = action === 'start';
    state = save({
      ...state,
      action,
      operation: crypto.randomUUID(),
      phase: 'pending',
      spent: state.spent + (start ? reserveMicros : 0),
      lastBusy: now,
      stopAt: start ? now + maxSeconds * 1000 : state.stopAt,
    });
    return transition(state);
  }
  async function transition(state) {
    let phase;
    try {
      phase = await execute({ ...state, maxSeconds }, call);
    } catch (e) {
      save({ ...state, phase: 'unknown' });
      throw e;
    }
    return save({ ...state, phase });
  }
  async function confirm(operation) {
    const state = read();
    if (!operation || operation !== state.operation || !['pending', 'unknown'].includes(state.phase))
      throw Error('receipt mismatch');
    const vm = await call('');
    if (
      vm.id !== instanceId ||
      vm.labels?.['orch-node'] !== node ||
      !['RUNNING', 'TERMINATED'].includes(vm.status)
    )
      throw Error('unconfirmed VM');
    return save({ ...state, phase: vm.status === 'RUNNING' ? 'running' : 'stopped' });
  }
  return { node, reconcile, read, confirm, close: () => db.close() };
}
export async function execute(vm, call) {
  const { instanceId, operation, action, maxSeconds } = vm;
  const before = await call('');
  if (before.id !== instanceId || before.labels?.['orch-node'] !== vm.node) throw Error('实例归属不匹配');
  const next = action === 'start' ? 'RUNNING' : 'TERMINATED';
  if (action === 'start') {
    const s = before.scheduling;
    if (
      before.status !== 'TERMINATED' ||
      s?.instanceTerminationAction !== 'STOP' ||
      !(Number(s.maxRunDuration?.seconds) > 0 && Number(s.maxRunDuration.seconds) <= maxSeconds)
    )
      throw Error('未满足定时停止约束');
  } else if (action !== 'stop' || before.status !== 'RUNNING') throw Error('停止状态不明确');
  const receipt = await call('/' + action + '?requestId=' + operation);
  if (receipt.error || receipt.targetId !== instanceId) throw Error('未确认操作');
  for (let i = 0; i < 36; i++) {
    const after = await call('');
    if (after.id !== instanceId) throw Error('实例已变化');
    if (after.status === next) return action === 'start' ? 'running' : 'stopped';
    await wait(5000);
  }
  throw Error('超时');
}
