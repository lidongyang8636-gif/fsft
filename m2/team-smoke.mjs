import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './validate.mjs';
import split from './examples/split.json' with { type: 'json' };
import status from './examples/status.json' with { type: 'json' };
import { localModel, runSdk } from './local-sdk.mjs';

assert.ok(process.argv[2], '用法: node m2/team-smoke.mjs <dsh/lib/bin.js>');
const cli = resolve(process.argv[2]);
const pkg = JSON.parse(readFileSync(resolve(cli, '../../package.json'), 'utf8'));
assert.equal(pkg.name, '@deepseek-ai/dsh');
assert.equal(pkg.version, '0.3.0-rc.3');
const repo = fileURLToPath(new URL('../', import.meta.url));
const [splitTask] = validate(split, repo).tasks;
const writer = status.bindings.app;
const reviewer = status.bindings['app-check'];
const action = (name, input, expectedError) => ({
  name,
  input,
  ...(expectedError === undefined ? {} : { expectedError }),
});
const dispatch = (taskId, prompt) => 'FSFT_DISPATCH=' + JSON.stringify({ taskId }) + '\n' + prompt;
const delegate = (name, taskId, prompt) => action('subagent', {
  name,
  description: 'FSFT ' + name,
  prompt: dispatch(taskId, prompt),
});
const send = (agent, message) => action('send_message', { agent, message });
const get = id => action('team_task_get', { task_id: id });
const update = (task, actionName) => action('team_task_update', {
  task_id: task.id, expected_revision: task.revision, action: actionName,
});
function create(task, blocked_by = []) {
  return action('team_task_create', { subject: 'FSFT ' + task.id, description: JSON.stringify(task.key),
    write_scopes: task.writes, blocked_by });
}

function dispatchTaskId(text) {
  const matches = [...text.matchAll(/^FSFT_DISPATCH=(\{[^\r\n]+\})$/gm)];
  assert.equal(matches.length, 1, '预期恰好一条 FSFT_DISPATCH 派单消息');
  const { taskId } = JSON.parse(matches[0][1]);
  assert.match(taskId, /^task-\d+$/);
  return taskId;
}

function* waitFor(marker, input) {
  for (let i = 0; i < 5; i++) {
    if (input.text.includes(marker)) return;
    input = yield action('wait_agent', { timeout_ms: 10000 });
  }
  throw new Error('未收到 ' + marker);
}

function* work(taskId, review) {
  const current = (yield get(taskId)).value;
  assert.equal(current.ready, true);
  const owned = (yield update(current, 'claim')).value;
  assert.equal(owned.owner, review ? writer : splitTask.seat);
  assert.equal(owned.status, 'in_progress');
  if (review) {
    const input = yield delegate('reviewer', taskId, 'T3: review shared task');
    yield* waitFor('T4:check-ok', input);
  }
  yield send('lead', review ? 'T2:writer-ready' : 'T2:split-ready');
}

function* runTeam() {
  const first = (yield create(splitTask)).value;
  const staleRevision = 0;
  const rejected = yield action('team_task_update', {
    task_id: first.id, expected_revision: staleRevision, action: 'edit', subject: 'FSFT stale edit',
  }, new RegExp(`^Error: stale team task "${first.id}" revision ${staleRevision}; current revision is ${first.revision}$`));
  assert.equal(rejected.isError, true);
  const unchanged = (yield get(first.id)).value;
  assert.equal(unchanged.revision, first.revision);
  assert.equal(unchanged.subject, first.subject);
  assert.equal(unchanged.status, 'pending');
  const plan = structuredClone(status);
  for (const draft of plan.tasks) draft.splitTaskId = first.id;
  const draft = validate(plan, repo).tasks.find(task => task.seat === writer);
  const next = (yield create(draft, [first.id])).value;
  assert.equal(next.ready, false);
  assert.deepEqual(next.blockedBy, [first.id]);
  const board = [];
  for (const [task, seat, marker] of [[first, splitTask.seat, 'T2:split-ready'], [next, writer, 'T2:writer-ready']]) {
    const input = yield delegate(seat, task.id, 'T1: claim shared task');
    yield* waitFor(marker, input);
    const owned = (yield get(task.id)).value;
    assert.equal(owned.owner, seat);
    assert.equal(owned.status, 'in_progress');
    const done = (yield update(owned, 'complete')).value;
    assert.equal(done.status, 'completed');
    assert.ok(done.revision > owned.revision);
    board.push(done);
  }
  const roster = yield action('list_agents', {});
  for (const name of ['lead', splitTask.seat, writer, reviewer]) assert.ok(roster.raw.includes(name + ' ['), roster.raw);
  return board;
}

function* review(taskId) {
  const view = (yield get(taskId)).value;
  assert.equal(view.owner, writer);
  yield send(writer, 'T4:check-ok');
}

function* restored(board) {
  const page = (yield action('team_task_list', { limit: 1 })).value;
  assert.equal(page.nextCursor, 1);
  const tail = (yield action('team_task_list', { cursor: page.nextCursor })).value;
  assert.deepEqual([...page.tasks, ...tail.tasks], board);
  return board;
}

function scenario(resume, board) {
  const threads = new Map();
  const dispatches = new Map();
  const rejections = [];
  let result;
  function start(name, taskId) {
    if (name === 'lead') return resume ? restored(board) : runTeam();
    assert.ok(taskId, name + ' 缺少派单任务 ID');
    if (name === splitTask.seat) return work(taskId, false);
    if (name === writer) return work(taskId, true);
    if (name === reviewer) return review(taskId);
    throw new Error('未知成员 ' + name);
  }
  function reply(body, index) {
    const blocks = body.messages.flatMap(m => m.content);
    const text = blocks.map(b => b.text ?? '').join('\n');
    const name = text.match(/Your name is "([^"]+)"/)?.[1];
    assert.ok(name, '模型请求缺少成员身份');
    if (process.env.FSFT_DEBUG) console.log(index, name, text.slice(-190));
    if (!threads.has(name)) {
      const taskId = name === 'lead' ? undefined : dispatchTaskId(text);
      if (taskId !== undefined) dispatches.set(name, taskId);
      threads.set(name, { steps: start(name, taskId) });
    }
    const thread = threads.get(name);
    const input = { text };
    if (thread.pending) {
      const block = blocks.findLast(b => b.tool_use_id === thread.pending.id);
      assert.ok(block, '缺少工具结果 ' + thread.pending.name);
      const raw = block.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('');
      if (process.env.FSFT_DEBUG) console.log(thread.pending.name, raw.slice(0, 380));
      if (thread.pending.expectedError !== undefined) {
        assert.equal(block.is_error, true, name + ' ' + thread.pending.name + ': 预期错误，收到 ' + raw);
        assert.match(raw, thread.pending.expectedError);
        input.isError = true;
        rejections.push({ agent: name, tool: thread.pending.name, raw });
      } else {
        assert.ok(!block.is_error, thread.pending.name + ': ' + raw);
        if (thread.pending.name.startsWith('team_task_')) input.value = JSON.parse(raw);
      }
      input.raw = raw;
    }
    const step = thread.steps.next(input);
    if (step.done) {
      thread.pending = null;
      if (name === 'lead' && step.value) result = step.value;
      return { type: 'text', text: 'OK' };
    }
    thread.pending = { type: 'tool_use', id: 'call-' + index, ...step.value };
    return thread.pending;
  }
  return { reply, result: () => result, dispatches, rejections };
}

const root = mkdtempSync(join(tmpdir(), 'fsft-m2-'));
try {
  mkdirSync(join(root, 'workspace'));
  writeFileSync(join(root, 'team.json'), JSON.stringify([
    { id: 'agent-team', config: { defaultEnabled: true } },
    { id: 'subagent', config: { maxDepth: 2 } },
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
  ]));
  let board;
  let staleEvidence;
  for (const resume of [false, true]) {
    const script = scenario(resume, board);
    const model = await localModel(script.reply);
    try {
      const events = await runSdk({ cli, root, model, sessionId: split.teamRoot, resume });
      model.check();
      if (process.env.FSFT_DEBUG) console.log([...new Set(events.map(item => item.event.type))]);
      const turns = events.filter(item => item.event.type === 'turn/end');
      assert.ok(turns.length);
      for (const { event } of turns) assert.equal(event.data.reason.kind, 'completed', JSON.stringify(event.data.reason));
      board = script.result();
      assert.ok(board, '任务板未核验');
      const report = { resume, requests: model.requests, turns: turns.length, board };
      if (resume) {
        assert.equal(script.dispatches.size, 0);
        assert.equal(script.rejections.length, 0);
      } else {
        assert.deepEqual([...script.dispatches], [
          [splitTask.seat, board[0].id],
          [writer, board[1].id],
          [reviewer, board[1].id],
        ]);
        assert.equal(script.rejections.length, 1);
        const failed = events.filter(({ event }) =>
          event.type === 'tool/result' && event.data.error?.code === 'TEAM_TASK_STALE_REVISION');
        assert.equal(failed.length, 1);
        const failure = failed[0].event.data;
        assert.equal(failure.message.isError, true);
        assert.equal(failure.error.name, 'TeamError');
        assert.equal(failure.error.code, 'TEAM_TASK_STALE_REVISION');
        const modelText = failure.message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('');
        assert.equal(script.rejections[0].raw, modelText);
        assert.equal(modelText,
          `Error: stale team task "${board[0].id}" revision 0; current revision is 1`);
        staleEvidence = {
          error: { name: failure.error.name, code: failure.error.code },
          modelText,
          checkedUnchanged: ['revision', 'subject', 'status'],
        };
        report.staleRejection = staleEvidence;
      }
      console.log(JSON.stringify(report));
    } finally {
      model.close();
    }
  }
  assert.ok(staleEvidence);
} finally {
  rmSync(root, { recursive: true, force: true });
}
