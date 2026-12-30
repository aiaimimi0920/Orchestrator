import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { frames, receiver, encode, seal, sha } from './wire.mjs';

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
  const request = async (path, input, signal) => {
    const binary = Buffer.isBuffer(input);
    const deadline = AbortSignal.timeout(binary || path === '/watch' ? 30000 : 8000);
    const res = await fetch(origin.replace(/\/$/, '') + path, {
      method: input ? 'POST' : 'GET',
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': binary ? 'application/octet-stream' : 'application/json',
        ...headers,
      },
      body: binary ? input : input ? JSON.stringify(input) : undefined,
    });
    if (!res.ok)
      throw Object.assign(Error(`HTTP ${res.status} ${path.split('?')[0]}`), { status: res.status });
    return res.json();
  };
  if (url.pathname.startsWith('/auth/application') || token.startsWith('orch_application_')) {
    const m =
      origin === url.origin + '/auth/application' &&
      /^orch_application_([a-f0-9]{64})\.([a-f0-9-]{36})\.[\w-]{43}$/.exec(token);
    if (!m) throw Error('invalid application token');
    request.workspace = m[1];
    request.project = m[2];
  }
  return request;
}

async function transport(hub, key, id, input) {
  if (!hub.project) return frames(key, id, input);
  if (input.scope !== hub.project) throw Error('application project mismatch');
  const data = encode(input);
  if (data.length <= 16000) return frames(key, id, input);
  if (data.length > 16 * 1024 * 1024) throw Error('compute input too large');
  const bytes = Buffer.from(seal(key, 'object:' + id, data), 'base64url');
  const { capability, size } = await hub('/objects', bytes);
  if (size !== bytes.length || !/^orch_object_[\w.-]{180,220}$/.test(capability))
    throw Error('invalid upload receipt');
  return frames(key, id, { capability, size, digest: sha(bytes) });
}

export async function dispatch(hub, policy, input, progress, alive, signal, attach, resume) {
  const id = resume?.dispatch ?? randomBytes(16).toString('hex'),
    read = receiver(policy.key, id),
    blocks = resume ? [[]] : await transport(hub, policy.key, id, input);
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
    if (resume) {
      const previous = await hub('/v1/tasks/' + resume.task);
      if (
        previous.task_id !== resume.task ||
        previous.req?.payload?.args?.[0] !== 'task.mjs' ||
        !previous.req.payload.args[1]?.startsWith(id + '.')
      )
        throw Error('invalid saved task');
      task.payload.args = previous.req.payload.args;
      receipt = { key, task: previous };
    } else
      try {
        receipt = await hub('/v1/task-submissions', { action: 'submit', key, task });
      } catch (e) {
        if (e.status && e.status < 500) throw e;
        receipt = await hub('/v1/task-submissions', { action: 'lookup', key });
      }
    submitMs += Date.now() - sent;
    const item = receipt.task,
      r = item.req;
    if (hub.project && !resume) task.payload.args.push('scope:' + hub.project);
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
      if (executing && !resume && attach) await attach(last, id);
      // A policy is an explicit owner opt-in to this one installed adapter only.
      if (item.state === 'awaiting_approval' && policy.approveEvaluator === true)
        await hub(path + '/approve', { approved: true });
      for (;;) {
        signal?.throwIfAborted();
        await alive();
        if (Date.now() > end) throw Error('evaluation deadline');
        const state = await hub(path + (hub.project ? '?wait=1' : ''));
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
              if (event.progress) {
                if (!resume || event.progress.step > (resume.step ?? 0)) await progress(event.progress);
              } else if (event.report) answer = event;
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
        const delay =
          state.state === 'awaiting_approval'
            ? 1500
            : !executing
              ? 80
              : Math.min(2000, 150 + Math.floor((Date.now() - sent) / 10));
        if (!hub.project || !['running', 'dispatched'].includes(state.state))
          await wait(delay, undefined, { signal });
      }
    } catch (e) {
      // A new leader may already be following this exact execution.
      if (e.fenced) terminal = true;
      throw e;
    } finally {
      if (!terminal) await hub(path + '/cancel', {});
    }
  }
  if (!answer) throw Error('missing authenticated result');
  return { ...answer, task: last, submitMs, eventMs, blocks: blocks.length };
}
