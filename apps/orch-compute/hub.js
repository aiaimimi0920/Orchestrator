import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { frames, receiver } from './wire.mjs';

export function client(origin, token, headers = {}) {
  const url = new URL(origin);
  if (
    !token ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  )
    throw Error('invalid endpoint');
  return async (path, input) => {
    const res = await fetch(origin.replace(/\/$/, '') + path, {
      method: input ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      body: input ? JSON.stringify(input) : undefined,
    });
    if (!res.ok)
      throw Object.assign(Error(`HTTP ${res.status} ${path.split('?')[0]}`), { status: res.status });
    return res.json();
  };
}

export async function dispatch(hub, policy, input, progress, alive, signal) {
  const id = randomBytes(16).toString('hex'),
    read = receiver(policy.key, id),
    blocks = frames(policy.key, id, input);
  let last,
    answer,
    submitMs = 0,
    eventMs = 0;
  const end = Date.now() + 7200000;
  for (const [index, block] of blocks.entries()) {
    const executing = index === blocks.length - 1;
    await alive();
    signal?.throwIfAborted();
    const key = randomBytes(16).toString('hex');
    const task = {
      title: 'Orch · isolated evaluation',
      project_id: policy.workspace,
      pinned_node_id: policy.node,
      affinity: 'pin_local_only',
      requires_approval: true,
      max_retries: 0,
      retry_on_disconnect: false,
      timeout_secs: 7200,
      payload: { kind: 'build_test', command: policy.nodeBinary, args: ['task.mjs', ...block], env: {} },
    };
    let receipt;
    const sent = Date.now();
    try {
      receipt = await hub('/v1/task-submissions', { action: 'submit', key, task });
    } catch (e) {
      if (e.status && e.status < 500) throw e;
      receipt = await hub('/v1/task-submissions', { action: 'lookup', key });
    }
    submitMs += Date.now() - sent;
    const item = receipt.task,
      r = item.req;
    if (
      receipt.key !== key ||
      !/^task_[a-z0-9_-]+$/.test(item.task_id) ||
      r.project_id !== task.project_id ||
      r.pinned_node_id !== policy.node ||
      r.payload.kind !== 'build_test' ||
      r.payload.command !== task.payload.command ||
      JSON.stringify(r.payload.args) !== JSON.stringify(task.payload.args) ||
      Object.keys(r.payload.env).length ||
      r.resource_leases.length ||
      r.max_retries !== 0 ||
      r.affinity !== task.affinity ||
      r.retry_on_disconnect !== false ||
      r.timeout_secs !== task.timeout_secs ||
      r.requires_approval !== true
    )
      throw Error('admission mismatch');
    last = item.task_id;
    const path = '/v1/tasks/' + last;
    let after = 0,
      terminal = false;
    try {
      // A policy is an explicit owner opt-in to this one installed adapter only.
      if (item.state === 'awaiting_approval' && policy.approveEvaluator === true)
        await hub(path + '/approve', { approved: true });
      for (;;) {
        signal?.throwIfAborted();
        await alive();
        if (Date.now() > end) throw Error('evaluation deadline');
        const state = await hub(path);
        if (state.assigned_node_id && state.assigned_node_id !== policy.node)
          throw Error('unexpected assignment');
        terminal = ['failed', 'cancelled', 'succeeded'].includes(state.state);
        if (state.state === 'cancelled')
          throw Object.assign(Error('approval denied or task cancelled'), { cancelled: true });
        if (state.state === 'failed') throw Error('Hub evaluation failed');
        // Staging blocks never execute. Single-step points have no live
        // checkpoints: read their authenticated output once, after success.
        if (executing && (terminal || (state.state === 'running' && input.problem?.steps > 1))) {
          for (;;) {
            const reading = Date.now();
            const rows = await hub(path + '/events?after_seq=' + after + '&limit=64');
            eventMs += Date.now() - reading;
            for (const row of rows) {
              if (row.seq <= after || row.task_id !== last) throw Error('event sequence');
              after = row.seq;
              if (row.stream !== 'stdout') continue;
              const event = read(row.message.trim());
              if (!event) continue;
              if (answer) throw Error('duplicate result');
              if (event.progress) await progress(event.progress);
              else if (event.report) answer = event;
              else throw Error('invalid receipt');
            }
            if (rows.length < 64) break;
          }
        }
        if (terminal) {
          if (state.assigned_node_id !== policy.node || state.exit_code !== 0)
            throw Error('invalid completion');
          break;
        }
        await wait(state.state === 'awaiting_approval' ? 1000 : executing ? 150 : 80, undefined, { signal });
      }
    } finally {
      if (!terminal) await hub(path + '/cancel', {});
    }
  }
  if (!answer) throw Error('missing authenticated result');
  return { ...answer, task: last, submitMs, eventMs, blocks: blocks.length };
}
