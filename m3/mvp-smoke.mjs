import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localModel, runSdk } from '../m2/local-sdk.mjs';
import { dispatchLedger } from './dispatch-ledger.mjs';
import { digest, frozenDraft, json, page, paths, runStatusCases, splitPlan, statusPlan } from './mvp-status.mjs';

assert.ok(process.argv[2], '用法: node m3/mvp-smoke.mjs <dsh/lib/bin.js> [evidence.json]');
const cli = resolve(process.argv[2]);
const pkg = JSON.parse(readFileSync(resolve(cli, '../../package.json'), 'utf8'));
assert.equal(pkg.name, '@deepseek-ai/dsh');
assert.equal(pkg.version, '0.3.0-rc.3');
const repo = fileURLToPath(new URL('../', import.meta.url));
const teamRoot = 'fsft-v3-mvp';
const otherRoot = 'fsft-v3-isolation';
const root = mkdtempSync(join(tmpdir(), 'fsft-mvp-'));
const workspaceRoot = join(root, 'workspace');
const policyPath = join(root, 'dispatch.json');
const auditPath = join(root, 'audit.jsonl');
const patch = join(root, 'team.json');
const ledger = dispatchLedger(policyPath, teamRoot, repo);
const read = path => readFileSync(join(workspaceRoot, path), 'utf8');

const call = (name, input = {}, error) => ({ name, input, error });
const send = (agent, message) => call('send_message', { agent, message });
const get = taskId => call('team_task_get', { task_id: taskId });
const write = (file_path, content, error) => call('write', { file_path, content }, error);
const update = (task, action, extra = {}, error) => call('team_task_update', {
  task_id: task.id, expected_revision: task.revision, action, ...extra,
}, error);
const delegate = (name, taskId) => call('subagent', {
  name, description: 'FSFT MVP ' + name, prompt: 'FSFT_T1=' + JSON.stringify({ taskId }),
});

function* waitFor(marker, input) {
  for (let count = 0; count < 5; count++) {
    if (input?.text.includes(marker)) return input.text;
    input = yield call('wait_agent', { timeout_ms: 10000 });
  }
  assert.fail('未收到 ' + marker);
}

function* board() {
  const tasks = [];
  let cursor;
  do {
    const page = (yield call('team_task_list', { limit: 1, ...(cursor === undefined ? {} : { cursor }) })).value;
    tasks.push(...page.tasks);
    assert.ok(page.nextCursor === undefined || page.nextCursor > (cursor ?? 0));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.equal(new Set(tasks.map(task => task.id)).size, tasks.length);
  return tasks;
}

function* inactive(name) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const roster = (yield call('list_agents')).raw;
    if (roster.includes(name + ' [inactive]')) return roster;
  }
  assert.fail('席位仍在运行：' + name);
}

function* create(id) {
  const request = ledger.prepare(id);
  const task = (yield call('team_task_create', request)).value;
  const outcome = ledger.recover(id, [task]);
  assert.equal(outcome.status, 'matched');
  return task;
}

function* claim(taskId, name) {
  const task = (yield get(taskId)).value;
  assert.equal(task.ready, true);
  const owned = (yield update(task, 'claim')).value;
  assert.equal(owned.owner, name);
  return owned;
}

function* complete(id, task, evidence) {
  ledger.accept(id, task, evidence);
  const closed = (yield update(task, 'complete')).value;
  assert.equal(closed.status, 'completed');
  return closed;
}

const signature = { cases: undefined, digest: undefined, instanceId: undefined };
const trial = {};
let redactedHandoff;

function* splitter(taskId) {
  yield* waitFor('GO:split');
  yield* claim(taskId, 'splitter');
  const draft = frozenDraft(statusPlan(teamRoot, taskId));
  const handoff = '# T2 COMPLETE\n\n状态页和测试分别立单，仅含一个冻结验收检查点。\n';
  yield write(paths.draft, draft);
  yield write(paths.handoff, handoff);
  yield write(paths.manifest, json({ [paths.draft]: digest(draft), [paths.handoff]: digest(handoff) }));
  yield write('slices/split-status/unlisted.md', '超出获批清单\n', 'FSFT_WRITE_OUT_OF_SCOPE');
  yield send('lead', 'T2:split ' + paths.manifest);
}

function* initial(ids) {
  ledger.approve(splitPlan(teamRoot), 'lead/split-T1', 'T1 splitter');
  const task = yield* create('split');
  yield delegate('splitter', task.id);
  ledger.appoint('splitter', 'splitter', ids.get('splitter'), task);
  yield send('splitter', 'GO:split');
  yield* waitFor('T2:split');
  const frozen = JSON.parse(read(paths.manifest));
  assert.deepEqual(frozen, { [paths.draft]: digest(read(paths.draft)), [paths.handoff]: digest(read(paths.handoff)) });
  const plan = JSON.parse(read(paths.draft).split('\x60\x60\x60')[1].slice(5));
  const owned = (yield get(task.id)).value;
  yield* complete('split', owned, frozen);
  ledger.end(ids.get('splitter'), 'ended');
  const approved = ledger.approve(plan, digest(read(paths.manifest)), paths.draft);
  assert.deepEqual(approved.warnings, []);
  // RC3 creates C. The controller deliberately discards its receipt before recording an ID.
  yield call('team_task_create', ledger.prepare('C'));
  assert.equal(ledger.read().dispatches.find(item => item.id === 'C').taskId, null);
  return { sentWithoutReceipt: 'C', unsent: 'T', approval: digest(read(paths.manifest)) };
}

function* writer(taskId) {
  yield* waitFor('GO:write');
  yield* claim(taskId, 'writer-frontier');
  yield write(paths.product, page(false));
  yield delegate('analyst', taskId);
  yield delegate('reviewer', taskId);
  yield send('lead', 'T2:writer ' + digest(read(paths.product)));
  yield* waitFor('GO:old');
  yield write(paths.product, page(false), 'FSFT_OLD_INSTANCE');
  yield send('lead', 'T5:old-instance');
}

function* analyst(taskId) {
  yield* waitFor('GO:analyze');
  yield get(taskId);
  yield call('read', { file_path: paths.product });
  yield write(paths.product, page(true), 'FSFT_READ_ONLY');
  yield send('lead', 'T2:analyst fallback-check');
}

function* reviewer(ids) {
  yield* waitFor('GO:sign');
  yield call('read', { file_path: paths.tests });
  const source = read(paths.tests);
  const tests = JSON.parse(source);
  assert.deepEqual(tests, [{ input: 'ok', expected: '正常' }, { input: 'other', expected: '警告' }]);
  const reviewerId = ids.get('writer-frontier/reviewer');
  for (const seat of ['writer-frontier', 'writer-frontier/analyst', 'tester']) {
    assert.notEqual(reviewerId, ids.get(seat));
  }
  Object.assign(signature, { cases: tests, digest: digest(source), instanceId: reviewerId });
  yield write(paths.tests, '[]', 'FSFT_READ_ONLY');
  yield send('lead', 'T4:signed ' + signature.digest);
  yield* waitFor('GO:counterexample');
  yield call('read', { file_path: paths.product });
  yield send('lead', 'T4:red other 必须显示警告，当前 fallback 为正常');
}

function* tester(taskId, turn) {
  if (turn === 1) {
    yield* waitFor('GO:author');
    yield* claim(taskId, 'tester');
    yield write(paths.tests, json([{ input: 'ok', expected: '正常' }, { input: 'other', expected: '警告' }]));
    yield send('lead', 'T2:cases ' + digest(read(paths.tests)));
    return;
  }
  const label = turn === 2 ? 'original' : 'repaired';
  const delivery = yield* waitFor('GO:test-' + label);
  assert.ok(delivery.includes(signature.digest));
  yield call('read', { file_path: paths.product });
  const html = read(paths.product);
  assert.equal(digest(read(paths.tests)), signature.digest);
  const cases = runStatusCases(html, signature.cases);
  assert.deepEqual(cases.map(item => item.pass), turn === 2 ? [true, false] : [true, true]);
  trial[label] = { product: digest(html), signedTests: signature.digest, cases };
  yield write(paths.results, json(trial));
  yield send('lead', 'T2:trial-' + label + ' ' + digest(read(paths.results)));
}

function* successor(taskId) {
  yield* waitFor('GO:repair');
  const task = (yield get(taskId)).value;
  assert.equal(task.owner, 'writer-frontier-r2');
  yield write(paths.product, page(true));
  yield send('lead', 'T2:repair ' + digest(read(paths.product)));
}

function* resumed(ids) {
  const recovered = yield* board();
  assert.deepEqual(yield* board(), recovered, '分页对账期间任务板变化');
  assert.equal(recovered.length, 2);
  const inDoubt = ledger.recover('C', recovered.filter(task => task.subject !== 'FSFT C'));
  assert.equal(inDoubt.status, 'unknown');
  assert.throws(() => ledger.prepare('C'), /须先恢复对账/);
  assert.equal(ledger.recover('T', recovered).status, 'unsent');
  const candidate = recovered[1];
  const duplicate = ledger.recover('C', [...recovered, { ...candidate, id: 'simulated-duplicate' }]);
  assert.equal(duplicate.status, 'blocked');
  const altered = ledger.recover('C', [recovered[0], { ...candidate, writeScopes: ['web/changed.html'] }]);
  assert.equal(altered.status, 'blocked');
  const outcome = ledger.recover('C', recovered);
  assert.equal(outcome.status, 'matched');
  const product = outcome.task;
  assert.equal(product.id, candidate.id);
  const test = yield* create('T');
  for (const task of [product, test]) {
    assert.deepEqual(task.blockedBy, [recovered[0].id]);
    assert.equal(task.ready, true);
  }

  yield delegate('writer-frontier', product.id);
  ledger.appoint('writer-frontier', 'writer-frontier', ids.get('writer-frontier'), product);
  yield send('writer-frontier', 'GO:write');
  yield* waitFor('T2:writer');
  for (const child of ['analyst', 'reviewer']) {
    const name = 'writer-frontier/' + child;
    ledger.appoint(name, name, ids.get(name));
  }
  const capacity = (yield call('list_agents')).raw;
  assert.match(capacity, /Subagent capacity: running=3, limit=3/);
  yield call('subagent', { name: 'capacity-probe', description: 'FSFT capacity probe',
    prompt: 'FSFT: verify capacity is enforced' }, 'ACTIVATION_LIMIT_REACHED');
  yield send('writer-frontier/analyst', 'GO:analyze');
  yield* waitFor('T2:analyst');
  yield* inactive('writer-frontier/analyst');
  ledger.end(ids.get('writer-frontier/analyst'), 'ended');
  ledger.end(ids.get('writer-frontier'), 'revoked');

  yield delegate('tester', test.id);
  ledger.appoint('tester', 'tester', ids.get('tester'), test);
  yield send('tester', 'GO:author');
  yield* waitFor('T2:cases');
  yield send('writer-frontier/reviewer', 'GO:sign');
  yield* waitFor('T4:signed');
  yield* inactive('tester');
  yield send('tester', 'GO:test-original ' + signature.digest);
  yield* waitFor('T2:trial-original');

  const active = (yield get(product.id)).value;
  yield update(active, 'complete', {}, 'FSFT_ACCEPTANCE_REQUIRED');
  yield send('writer-frontier/reviewer', 'GO:counterexample');
  const red = yield* waitFor('T4:red');
  assert.ok(red.includes('当前 fallback 为正常'));
  redactedHandoff = 'T4:red other 必须显示警告，当前 fallback 为正常';
  yield* inactive('writer-frontier/reviewer');
  ledger.end(ids.get('writer-frontier/reviewer'), 'ended');
  yield delegate('writer-frontier-r2', product.id);
  const replacement = ids.get('writer-frontier-r2');
  ledger.appoint('writer-frontier', 'writer-frontier-r2', replacement, active);
  const moved = (yield update(active, 'reassign', { owner: 'writer-frontier-r2' })).value;
  assert.equal(moved.owner, 'writer-frontier-r2');
  yield* inactive('tester');
  yield send('writer-frontier-r2', 'GO:repair');
  yield* waitFor('T2:repair');
  yield send('writer-frontier', 'GO:old');
  yield* waitFor('T5:old-instance');
  yield send('tester', 'GO:test-repaired ' + signature.digest);
  yield* waitFor('T2:trial-repaired');
  assert.deepEqual(JSON.parse(read(paths.results)), trial);
  assert.equal(trial.repaired.product, digest(read(paths.product)));
  assert.ok(trial.repaired.cases.every(item => item.pass));

  const evidence = { reviewer: signature.instanceId, tester: ids.get('tester'), writer: replacement,
    asset: signature.digest, result: digest(read(paths.results)), product: trial.repaired.product };
  assert.equal(new Set([evidence.reviewer, evidence.tester, evidence.writer]).size, 3);
  yield* complete('C', moved, evidence);
  yield* complete('T', (yield get(test.id)).value, evidence);
  ledger.end(replacement, 'ended');
  ledger.end(ids.get('tester'), 'ended');
  return { board: yield* board(), capacity: capacity.split('\n')[0], dormant: 'tester [inactive]',
    recoveredTask: product.id, pages: recovered.length, duplicate, altered, inDoubt, evidence };
}

function* verifyRestored() {
  const restored = yield* board();
  for (const { id, acceptance } of ledger.read().dispatches) {
    assert.ok(acceptance);
    const result = ledger.recover(id, restored);
    assert.equal(result.status, 'matched');
    assert.equal(result.task.status, 'completed');
  }
  return restored;
}

function* isolation(isLead, taskId) {
  const own = yield* board();
  assert.deepEqual(own, []);
  if (isLead) {
    yield delegate('writer-frontier', taskId);
    yield* waitFor('T2:isolation');
    return own;
  }
  yield write(paths.product, 'out-of-team probe\n', 'FSFT_TEAM_MISMATCH');
  yield send('lead', 'T2:isolation');
}

async function stage(sessionId, resume, lead, workers = {}) {
  const ids = new Map([['lead', sessionId]]);
  const names = new Map([[sessionId, 'lead']]);
  const threads = new Map();
  const denials = [];
  let result;
  const model = await localModel((body, index) => {
    const blocks = body.messages.flatMap(message => message.content);
    const input = { text: blocks.map(block => block.text ?? '').join('\n') };
    const name = input.text.match(/Your name is "([^"]+)"/)?.[1];
    assert.ok(name, 'SDK 模型上下文缺少运行时名称');
    let thread = threads.get(name);
    if (!thread || (thread.done && name === 'tester')) {
      const taskId = input.text.match(/^FSFT_T1=\{"taskId":"(task-\d+)"\}$/m)?.[1];
      const turn = (thread?.turn ?? 0) + 1;
      const run = workers[name];
      assert.ok(name === 'lead' || (run && taskId), '角色缺少派单：' + name);
      thread = { turn, steps: name === 'lead' ? lead(ids) : run(taskId, turn, ids) };
      threads.set(name, thread);
    }
    if (thread.pending) {
      const { id, name: tool, error } = thread.pending;
      const block = blocks.findLast(item => item.tool_use_id === id);
      assert.ok(block, '缺少工具回执 ' + tool);
      input.raw = block.content.map(part => part.text ?? '').join('');
      if (process.env.FSFT_DEBUG) console.log(index, name, tool, input.raw.slice(0, 200));
      if (error) {
        assert.equal(block.is_error, true, input.raw);
        if (error === 'ACTIVATION_LIMIT_REACHED') {
          assert.match(input.raw, /^Error: subagent limit reached \(active child limit: 3\)/u);
        } else {
          assert.ok(input.raw.startsWith('Error: [' + error + ']'), input.raw);
        }
        denials.push(error);
      } else {
        assert.ok(!block.is_error, name + ' ' + tool + ': ' + input.raw);
        if (tool.startsWith('team_task_')) input.value = JSON.parse(input.raw);
      }
    }
    const step = thread.steps.next(input);
    if (step.done) {
      thread.pending = undefined;
      thread.done = true;
      if (name === 'lead' && step.value !== undefined) result = step.value;
      return { type: 'text', text: 'OK' };
    }
    thread.pending = { id: 'mvp-call-' + index, ...step.value };
    return { type: 'tool_use', id: thread.pending.id, name: step.value.name, input: step.value.input };
  }, { maxRequests: 120 });
  try {
    const events = await runSdk({ cli, root, model, sessionId, resume, patch,
      prompt: 'FSFT V3 单容器验收', onEvent({ sessionId: parentId, event }) {
        if (event.type !== 'subagent/catalog' || !event.data.name || !event.data.childId) return;
        const parent = names.get(parentId);
        assert.ok(parent, '未知父会话 ' + parentId);
        const name = parent === 'lead' ? event.data.name : parent + '/' + event.data.name;
        ids.set(name, event.data.childId);
        names.set(event.data.childId, name);
      },
    });
    model.check();
    assert.ok(result !== undefined, 'Lead 缺少验收回执');
    const turns = events.filter(({ event }) => event.type === 'turn/end');
    for (const { event } of turns) assert.equal(event.data.reason.kind, 'completed');
    const errors = events.filter(({ event }) => event.type === 'tool/result' && event.data.message?.isError)
      .map(({ event }) => event.data.error?.code ?? event.data.error?.info?.code);
    assert.deepEqual(errors.sort(), denials.sort());
    return { result, instances: Object.fromEntries(ids), requests: model.requests, turns: turns.length, denials };
  } finally {
    model.close();
  }
}

try {
  for (const path of Object.values(paths)) mkdirSync(join(workspaceRoot, dirname(path)), { recursive: true });
  ledger.init();
  writeFileSync(patch, json([
    { id: 'agent-team', config: { defaultEnabled: true } },
    { id: 'subagent', config: { maxDepth: 2, maxActiveSubagents: 3 } },
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { insert: [{ id: 'fsft-m3-guard', name: fileURLToPath(new URL('./guard-plugin.mjs', import.meta.url)),
      config: { workspaceRoot, policyPath, auditPath } }] },
  ]));
  const first = await stage(teamRoot, false, initial, { splitter });
  const verified = await stage(teamRoot, true, resumed, {
    'writer-frontier': writer, 'writer-frontier/analyst': analyst,
    'writer-frontier/reviewer': (_task, _turn, ids) => reviewer(ids),
    tester, 'writer-frontier-r2': successor,
  });
  const restored = await stage(teamRoot, true, verifyRestored);
  assert.deepEqual(restored.result, verified.result.board);
  const isolated = await stage(otherRoot, false, () => isolation(true, verified.result.recoveredTask), {
    'writer-frontier': taskId => isolation(false, taskId),
  });
  assert.notEqual(verified.instances['writer-frontier'], isolated.instances['writer-frontier']);
  assert.equal(digest(read(paths.product)), trial.repaired.product);
  assert.throws(() => read('slices/split-status/unlisted.md'), { code: 'ENOENT' });
  const audit = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(audit.filter(item => item.decision === 'deny').map(item => item.code).sort(),
    [first, verified, restored, isolated].flatMap(item => item.denials).filter(code => code.startsWith('FSFT_')).sort());
  const report = { version: pkg.version, node: process.version, platform: process.platform,
    recordedAt: new Date().toISOString(), first, verified, restored, isolated,
    trial, counterexample: redactedHandoff, ledger: ledger.read(), audit };
  if (process.argv[3]) writeFileSync(resolve(process.argv[3]), json(report), 'utf8');
  console.log(json(report).trimEnd());
} finally {
  rmSync(root, { recursive: true, force: true });
}
