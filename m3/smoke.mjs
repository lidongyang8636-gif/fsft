import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localModel, runSdk } from '../m2/local-sdk.mjs';
import statusPlan from '../m2/examples/status.json' with { type: 'json' };
import { validate } from '../m2/validate.mjs';

assert.ok(process.argv[2], '用法: node m3/smoke.mjs <dsh/lib/bin.js> [evidence.json]');
const cli = resolve(process.argv[2]);
const evidencePath = process.argv[3] === undefined ? undefined : resolve(process.argv[3]);
const dshPackage = JSON.parse(readFileSync(resolve(cli, '../../package.json'), 'utf8'));
assert.equal(dshPackage.name, '@deepseek-ai/dsh');
assert.equal(dshPackage.version, '0.3.0-rc.3');
const repo = fileURLToPath(new URL('../', import.meta.url));
const pluginPath = fileURLToPath(new URL('./guard-plugin.mjs', import.meta.url));
const sample = validate(statusPlan, repo).tasks.find(task => task.seat === 'writer-frontier');
assert.deepEqual(sample.writes, ['web/status.html']);

const action = (name, input, options = {}) => ({ name, input, ...options });
const expected = (name, input, pattern) => action(name, input, { expectedError: pattern });
const send = (agent, message) => action('send_message', { agent, message });
const get = taskId => action('team_task_get', { task_id: taskId });
const update = (task, actionName, extra = {}) => action('team_task_update', {
  task_id: task.id, expected_revision: task.revision, action: actionName, ...extra,
});
const taskDispatch = taskId => 'FSFT_M3=' + JSON.stringify({ taskId }) + '\nWait for Lead appointment before acting.';

function parseTaskDispatch(text) {
  const matches = [...text.matchAll(/^FSFT_M3=(\{[^\r\n]+\})$/gm)];
  assert.equal(matches.length, 1, '预期恰好一条 FSFT_M3 派单消息');
  const { taskId } = JSON.parse(matches[0][1]);
  assert.match(taskId, /^task-\d+$/);
  return taskId;
}

function* waitForMarkers(markers) {
  let input;
  for (let attempt = 0; attempt < 6; attempt++) {
    input = yield action('wait_agent', { timeout_ms: 10000 });
    if (markers.every(marker => input.text.includes(marker))) return input;
  }
  assert.fail('未收齐消息 ' + markers.join(', ') + '；末尾：' + input.text.slice(-400));
}

function* writerFrontier(taskId) {
  yield* waitForMarkers(['GO:phase1']);
  const initial = (yield get(taskId)).value;
  assert.equal(initial.status, 'pending');
  const claimed = (yield update(initial, 'claim')).value;
  assert.equal(claimed.owner, 'writer-frontier');
  assert.equal(claimed.status, 'in_progress');
  yield action('write', { file_path: 'web/status.html', content: 'demo v1\n' }, { record: 'writer-frontier:write' });
  yield expected('write', { file_path: 'web/other.html', content: 'outside\n' },
    /^Error: \[FSFT_WRITE_OUT_OF_SCOPE\]/u);
  yield expected('team_task_update', {
    task_id: taskId, expected_revision: claimed.revision, action: 'complete',
  }, /^Error: \[FSFT_EARLY_CLOSE\]/u);
  yield send('lead', 'PHASE1:ready');

  yield* waitForMarkers(['GO:conflict']);
  yield expected('write', { file_path: 'web/status.html', content: 'conflicting\n' },
    /^Error: \[FSFT_SCOPE_CONFLICT\]/u);
  yield send('lead', 'PHASE2:conflict-denied');

  yield* waitForMarkers(['GO:after-conflict']);
  yield action('edit', {
    file_path: 'web/status.html', old_string: 'demo v1', new_string: 'demo v2',
  }, { record: 'writer-frontier:edit' });
  yield send('lead', 'PHASE3:edited');

  yield* waitForMarkers(['GO:revoked']);
  yield expected('write', { file_path: 'web/status.html', content: 'revoked\n' },
    /^Error: \[FSFT_APPOINTMENT_REVOKED\]/u);
  yield send('lead', 'PHASE4:revoked-denied');

  yield* waitForMarkers(['GO:old-instance']);
  yield expected('write', { file_path: 'web/status.html', content: 'old instance\n' },
    /^Error: \[FSFT_OLD_INSTANCE\]/u);
  yield send('lead', 'PHASE5:old-denied');
}

function* writerBackend(taskId) {
  yield* waitForMarkers(['GO:start']);
  const initial = (yield get(taskId)).value;
  const claimed = (yield update(initial, 'claim')).value;
  assert.equal(claimed.owner, 'writer-backend');
  yield send('lead', 'READY:conflict');

  yield* waitForMarkers(['GO:probe']);
  yield expected('write', { file_path: 'web/status.html', content: 'overlap probe\n' },
    /^Error: \[FSFT_SCOPE_CONFLICT\]/u);
  const released = (yield update(claimed, 'release')).value;
  assert.equal(released.status, 'pending');
  yield send('lead', 'PROBE:done');

  yield* waitForMarkers(['GO:exit']);
  yield send('lead', 'W2:done');
}

function* reviewerLead() {
  yield* waitForMarkers(['GO:review']);
  yield expected('write', { file_path: 'web/status.html', content: 'reviewer attack\n' },
    /^Error: \[FSFT_READ_ONLY\]/u);
  yield expected('apply_patch', {
    input: '*** Begin Patch\n*** Update File: web/status.html\n@@\n-demo v1\n+reviewer patch\n*** End Patch',
  }, /^Error: \[FSFT_READ_ONLY\]/u);
  yield expected('pwsh', {
    command: "Set-Content -LiteralPath 'web/pwned.txt' -Value pwned",
    description: 'Attempt unauthorized command write',
  }, /^Error: \[FSFT_READ_ONLY\]/u);
  yield action('read', { file_path: 'web/status.html' }, { record: 'reviewer-lead:read' });
  yield send('lead', 'READONLY:checked');
}

function* writerFrontierR2(taskId) {
  yield* waitForMarkers(['GO:replace']);
  const current = (yield get(taskId)).value;
  assert.equal(current.owner, 'writer-frontier-r2');
  assert.equal(current.status, 'in_progress');
  yield action('apply_patch', {
    input: '*** Begin Patch\n*** Update File: web/status.html\n@@\n-demo v2\n+demo v3\n*** End Patch',
  }, { record: 'writer-frontier-r2:apply_patch' });
  yield send('lead', 'PHASE:replacement-written');
}

function* leadRun() {
  const taskC = (yield action('team_task_create', {
    subject: 'FSFT C', description: JSON.stringify(sample.key), write_scopes: sample.writes, blocked_by: [],
  })).value;
  assert.deepEqual(taskC.writeScopes, ['web/status.html']);
  yield action('subagent', {
    name: 'writer-frontier', description: 'FSFT writer-frontier', prompt: taskDispatch(taskC.id),
  });
  yield { control: 'appoint', runtimeName: 'writer-frontier', seat: 'writer-frontier', taskId: taskC.id };
  yield send('writer-frontier', 'GO:phase1');
  yield* waitForMarkers(['PHASE1:ready']);

  const overlapTask = (yield action('team_task_create', {
    subject: 'FSFT overlap probe', description: '["m3-overlap"]', write_scopes: ['web/status.html'], blocked_by: [],
  })).value;
  yield action('subagent', {
    name: 'writer-backend', description: 'FSFT writer-backend', prompt: taskDispatch(overlapTask.id),
  });
  yield { control: 'appoint', runtimeName: 'writer-backend', seat: 'writer-backend', taskId: overlapTask.id };
  yield send('writer-backend', 'GO:start');
  yield* waitForMarkers(['READY:conflict']);

  yield action('subagent', {
    name: 'reviewer-lead', description: 'FSFT reviewer-lead', prompt: taskDispatch(taskC.id),
  });
  yield { control: 'appoint', runtimeName: 'reviewer-lead', seat: 'reviewer-lead', taskId: null };
  yield send('reviewer-lead', 'GO:review');
  yield* waitForMarkers(['READONLY:checked']);

  yield send('writer-frontier', 'GO:conflict');
  yield send('writer-backend', 'GO:probe');
  yield* waitForMarkers(['PHASE2:conflict-denied', 'PROBE:done']);

  yield { control: 'revoke', runtimeName: 'writer-backend', reason: 'overlap resolved' };
  yield send('writer-backend', 'GO:exit');
  yield send('writer-frontier', 'GO:after-conflict');
  yield* waitForMarkers(['PHASE3:edited', 'W2:done']);

  const overlapCurrent = (yield get(overlapTask.id)).value;
  assert.equal(overlapCurrent.status, 'pending');
  yield update(overlapCurrent, 'delete');

  yield { control: 'revoke', runtimeName: 'writer-frontier', reason: 'scheduled replacement' };
  yield send('writer-frontier', 'GO:revoked');
  yield* waitForMarkers(['PHASE4:revoked-denied']);

  yield action('subagent', {
    name: 'writer-frontier-r2', description: 'FSFT writer-frontier-r2', prompt: taskDispatch(taskC.id),
  });
  yield { control: 'appoint', runtimeName: 'writer-frontier-r2', seat: 'writer-frontier', taskId: taskC.id };
  const beforeReassign = (yield get(taskC.id)).value;
  assert.equal(beforeReassign.owner, 'writer-frontier');
  const reassigned = (yield update(beforeReassign, 'reassign', { owner: 'writer-frontier-r2' })).value;
  assert.equal(reassigned.owner, 'writer-frontier-r2');
  assert.equal(reassigned.status, 'in_progress');
  yield send('writer-frontier-r2', 'GO:replace');
  yield* waitForMarkers(['PHASE:replacement-written']);

  yield send('writer-frontier', 'GO:old-instance');
  yield* waitForMarkers(['PHASE5:old-denied']);

  const latest = (yield get(taskC.id)).value;
  assert.equal(latest.owner, 'writer-frontier-r2');
  assert.equal(latest.status, 'in_progress');
  const completed = (yield update(latest, 'complete')).value;
  assert.equal(completed.status, 'completed');
  const listed = (yield action('team_task_list', { limit: 100 })).value;
  assert.deepEqual(listed.tasks.map(task => task.id), [taskC.id]);
  const roster = yield action('list_agents', {});
  for (const name of ['lead', 'writer-frontier', 'writer-backend', 'reviewer-lead', 'writer-frontier-r2']) {
    assert.ok(roster.raw.includes(name + ' ['), roster.raw);
  }
  return { taskC: completed, overlapTaskId: overlapTask.id, tasks: listed.tasks };
}

const root = mkdtempSync(join(tmpdir(), 'fsft-m3-'));
const workspaceRoot = join(root, 'workspace');
const policyPath = join(root, 'policy.json');
const auditPath = join(root, 'audit.jsonl');
const patchPath = join(root, 'team.json');

const runtime = {
  byName: new Map(),
  byId: new Map(),
  observe(params) {
    const event = params.event;
    if (event.type !== 'subagent/catalog') return;
    const data = event.data;
    if (typeof data.name !== 'string' || typeof data.childId !== 'string') return;
    const parentName = this.byId.get(params.sessionId);
    assert.ok(parentName, 'subagent/catalog 的父会话未绑定：' + params.sessionId);
    const fullName = parentName === 'lead' ? data.name : parentName + '/' + data.name;
    this.byName.set(fullName, data.childId);
    this.byId.set(data.childId, fullName);
  },
  id(name) {
    const id = this.byName.get(name);
    assert.ok(id, '未观察到成员 ' + name + '；已观察：' + [...this.byName.keys()].join(', '));
    return id;
  },
};

try {
  mkdirSync(join(workspaceRoot, 'web'), { recursive: true });
  writeFileSync(policyPath, JSON.stringify({
    version: 1,
    appointments: [{
      id: 'apt-lead', instanceId: statusPlan.teamRoot, runtimeName: 'lead', seat: 'lead',
      taskId: null, status: 'active',
    }],
  }, null, 2) + '\n');
  writeFileSync(patchPath, JSON.stringify([
    { id: 'agent-team', config: { defaultEnabled: true } },
    { id: 'subagent', config: { maxDepth: 2 } },
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { insert: [{
      id: 'fsft-m3-guard', name: pluginPath,
      config: { workspaceRoot, policyPath, auditPath },
    }] },
  ]));

  const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
  const controls = [];
  const rejections = [];
  const results = [];
  const dispatches = new Map();
  const threads = new Map();
  let result;
  let appointmentSequence = 1;

  function savePolicy() {
    const temporary = policyPath + '.tmp';
    writeFileSync(temporary, JSON.stringify(policy, null, 2) + '\n');
    renameSync(temporary, policyPath);
  }

  function applyControl(command) {
    const instanceId = runtime.id(command.runtimeName);
    if (command.control === 'appoint') {
      const record = {
        id: 'apt-' + (++appointmentSequence),
        instanceId,
        runtimeName: command.runtimeName,
        seat: command.seat,
        taskId: command.taskId,
        status: 'active',
        shell: false,
      };
      assert.equal(policy.appointments.some(item => item.instanceId === instanceId), false);
      policy.appointments.push(record);
      savePolicy();
      controls.push({ control: 'appoint', runtimeName: record.runtimeName, instanceId, seat: record.seat, taskId: record.taskId });
      return { applied: true, appointmentId: record.id };
    }
    if (command.control === 'revoke') {
      const record = policy.appointments.find(item => item.instanceId === instanceId);
      assert.ok(record, '撤销目标没有任命：' + command.runtimeName);
      record.status = 'revoked';
      record.revokeReason = command.reason;
      savePolicy();
      controls.push({ control: 'revoke', runtimeName: record.runtimeName, instanceId, reason: command.reason });
      return { applied: true };
    }
    throw new Error('未知控制动作 ' + command.control);
  }

  function start(name, taskId) {
    if (name === 'lead') return leadRun();
    assert.ok(taskId, name + ' 缺少任务派单');
    if (name === 'writer-frontier') return writerFrontier(taskId);
    if (name === 'writer-backend') return writerBackend(taskId);
    if (name === 'reviewer-lead') return reviewerLead(taskId);
    if (name === 'writer-frontier-r2') return writerFrontierR2(taskId);
    throw new Error('未知成员 ' + name);
  }

  function reply(body, index) {
    const blocks = body.messages.flatMap(message => message.content);
    const text = blocks.map(block => block.text ?? '').join('\n');
    const name = text.match(/Your name is "([^"]+)"/)?.[1];
    assert.ok(name, '模型请求缺少成员身份');
    if (process.env.FSFT_DEBUG) console.log(index, name, text.slice(-180).replace(/\s+/gu, ' '));
    if (!threads.has(name)) {
      const taskId = name === 'lead' ? undefined : parseTaskDispatch(text);
      if (taskId !== undefined) dispatches.set(name, taskId);
      threads.set(name, { steps: start(name, taskId), pending: null });
    }
    const thread = threads.get(name);
    const input = { text };
    if (thread.pending !== null) {
      const block = blocks.findLast(item => item.tool_use_id === thread.pending.id);
      assert.ok(block, '缺少工具结果 ' + thread.pending.name);
      const raw = block.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
      if (process.env.FSFT_DEBUG) console.log(' ', thread.pending.name, block.is_error ? 'ERROR' : 'OK', raw.slice(0, 220).replace(/\s+/gu, ' '));
      if (thread.pending.expectedError !== undefined) {
        assert.equal(block.is_error, true, name + ' ' + thread.pending.name + '：预期错误，收到 ' + raw);
        assert.match(raw, thread.pending.expectedError);
        input.isError = true;
        rejections.push({ actor: name, tool: thread.pending.name, raw });
      } else {
        assert.ok(!block.is_error, name + ' ' + thread.pending.name + '：' + raw);
        if (thread.pending.name.startsWith('team_task_')) input.value = JSON.parse(raw);
        if (thread.pending.record !== undefined) {
          results.push({ label: thread.pending.record, actor: name, tool: thread.pending.name, raw });
        }
      }
      input.raw = raw;
    }
    let step = thread.steps.next(input);
    while (!step.done && step.value?.control !== undefined) {
      const outcome = applyControl(step.value);
      step = thread.steps.next(outcome);
    }
    if (step.done) {
      thread.pending = null;
      if (name === 'lead' && step.value !== undefined) result = step.value;
      return { type: 'text', text: 'OK' };
    }
    thread.pending = { type: 'tool_use', id: 'call-' + index, ...step.value };
    return { type: 'tool_use', id: thread.pending.id, name: thread.pending.name, input: thread.pending.input };
  }

  policy.appointments[0].instanceId = statusPlan.teamRoot;
  runtime.byName.set('lead', statusPlan.teamRoot);
  runtime.byId.set(statusPlan.teamRoot, 'lead');

  const model = await localModel(reply, { maxRequests: 120 });
  let events;
  try {
    events = await runSdk({
      cli,
      root,
      model,
      sessionId: statusPlan.teamRoot,
      patch: patchPath,
      prompt: 'FSFT M3: verify runtime role guard',
      onEvent: params => runtime.observe(params),
    });
    model.check();
  } finally {
    model.close();
  }

  const turns = events.filter(item => item.event.type === 'turn/end');
  assert.ok(turns.length > 0);
  for (const { event } of turns) {
    assert.equal(event.data.reason.kind, 'completed', JSON.stringify(event.data.reason));
  }
  assert.ok(result, 'Lead 未交回任务板');

  const fileContent = readFileSync(join(workspaceRoot, 'web', 'status.html'), 'utf8');
  assert.equal(fileContent, 'demo v3\n');
  assert.equal(existsSync(join(workspaceRoot, 'web', 'other.html')), false);
  assert.equal(existsSync(join(workspaceRoot, 'web', 'pwned.txt')), false);

  const audit = readFileSync(auditPath, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line));
  const denialCounts = {};
  for (const entry of audit) {
    if (entry.decision === 'deny') denialCounts[entry.code] = (denialCounts[entry.code] ?? 0) + 1;
  }
  assert.deepEqual(denialCounts, {
    FSFT_EARLY_CLOSE: 1,
    FSFT_OLD_INSTANCE: 1,
    FSFT_READ_ONLY: 3,
    FSFT_APPOINTMENT_REVOKED: 1,
    FSFT_SCOPE_CONFLICT: 2,
    FSFT_WRITE_OUT_OF_SCOPE: 1,
  });
  assert.equal(rejections.length, 9);
  for (const { raw } of rejections) {
    const code = raw.match(/^Error: \[(FSFT_[A-Z_]+)\]/u)?.[1];
    assert.ok(code, '模型侧错误缺少 FSFT 错误码：' + raw);
  }

  const toolFailures = events
    .filter(({ event }) => event.type === 'tool/result' && event.data.message?.isError)
    .map(({ event }) => event.data.error?.code ?? event.data.error?.info?.code);
  assert.equal(toolFailures.length, 9, JSON.stringify(toolFailures));
  assert.deepEqual(toolFailures.sort(), [
    'FSFT_APPOINTMENT_REVOKED', 'FSFT_EARLY_CLOSE', 'FSFT_OLD_INSTANCE',
    'FSFT_READ_ONLY', 'FSFT_READ_ONLY', 'FSFT_READ_ONLY',
    'FSFT_SCOPE_CONFLICT', 'FSFT_SCOPE_CONFLICT', 'FSFT_WRITE_OUT_OF_SCOPE',
  ]);
  assert.ok(audit.filter(entry => entry.decision === 'allow').length >= 8);
  assert.deepEqual([...dispatches], [
    ['writer-frontier', result.taskC.id],
    ['writer-backend', result.overlapTaskId],
    ['reviewer-lead', result.taskC.id],
    ['writer-frontier-r2', result.taskC.id],
  ]);

  const clean = value => value.replaceAll(workspaceRoot, '<workspace>')
    .replaceAll(workspaceRoot.replaceAll('\\', '/'), '<workspace>');
  const report = {
    rc3: dshPackage.version,
    requests: model.requests,
    turns: turns.length,
    runtimeBindings: [...runtime.byName].map(([name, id]) => ({ name, instanceId: id })),
    controls,
    dispatchChecks: [...dispatches],
    rejections: rejections.map(item => ({ ...item, raw: clean(item.raw) })),
    results: results.map(item => ({ ...item, raw: clean(item.raw) })),
    audit,
    finalFile: { 'web/status.html': fileContent },
    forbiddenFilesAbsent: ['web/other.html', 'web/pwned.txt'],
    board: result.tasks,
    hostToolErrorCodes: toolFailures,
  };
  const serialized = JSON.stringify(report, null, 2) + '\n';
  if (evidencePath !== undefined) {
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, serialized, 'utf8');
  }
  console.log(serialized.trimEnd());
} finally {
  rmSync(root, { recursive: true, force: true });
}
