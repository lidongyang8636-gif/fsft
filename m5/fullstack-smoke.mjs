#!/usr/bin/env node
// M5 · 用一次跨端改动重放 M1 §5（单 Team，真实 RC3 SDK + 回环脚本模型 + 守卫 + 派单台账）。
// 覆盖：分两批批准；建单回执丢失后翻页找回；样本归属裁决；第二轮切分；独立签核；
// D 复测失败 → Lead 暂停 D、重开 C → 原 writer 下一轮返修 → 重新独立审查与验收 → D 重跑受影响用例。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localModel, runSdk } from '../m2/local-sdk.mjs';
import { dispatchLedger } from '../m3/dispatch-ledger.mjs';
import { digest, json, page as statusPage, runStatusCases } from '../m3/mvp-status.mjs';
import splitExample from '../m2/examples/split.json' with { type: 'json' };
import statusExample from '../m2/examples/status.json' with { type: 'json' };

assert.ok(process.argv[2], '用法: node m5/fullstack-smoke.mjs <dsh/lib/bin.js> [evidence.json]');
const cli = resolve(process.argv[2]);
const pkg = JSON.parse(readFileSync(resolve(cli, '../../package.json'), 'utf8'));
assert.equal(pkg.name, '@deepseek-ai/dsh');
assert.equal(pkg.version, '0.3.0-rc.3');
const repo = fileURLToPath(new URL('../', import.meta.url));
const teamRoot = 'fsft-v3-fullstack';
const root = mkdtempSync(join(tmpdir(), 'fsft-m5-fullstack-'));
const workspaceRoot = join(root, 'workspace');
const policyPath = join(root, 'dispatch.json');
const auditPath = join(root, 'audit.jsonl');
const patch = join(root, 'team.json');
const ledger = dispatchLedger(policyPath, teamRoot, repo);
const read = path => readFileSync(join(workspaceRoot, path), 'utf8');

const paths = {
  contract: 'docs/status.md',
  draftA: 'slices/split-status/drafts/1/A.md',
  draftB: 'slices/split-status/drafts/1/B.md',
  draftC: 'slices/split-status/drafts/1/C.md',
  draftD: 'slices/split-status/drafts/1/D.md',
  handoff1: 'slices/split-status/HANDOFF.1.md',
  manifest1: 'slices/split-status/frozen.1.json',
  draftS2: 'slices/split-status/drafts/2/S.md',
  draftB2: 'slices/split-status/drafts/2/B.md',
  draftD2: 'slices/split-status/drafts/2/D.md',
  handoff2: 'slices/split-status/HANDOFF.2.md',
  manifest2: 'slices/split-status/frozen.2.json',
  unlisted: 'slices/split-status/unlisted.md',
  device: 'device/status.c',
  server: 'server/Status.java',
  web: 'web/status.html',
  samples: 'tests/status.json',
  script: 'tests/replay.mjs',
  result: 'tests/result.json',
};
const CONTRACT_TEXT = '# 状态值契约 v1（冻结）\n\n'
  + '§2 值域：ok、busy 与未知值。\n'
  + '§3 旧设备：旧设备把 error 当作未知状态上报。\n'
  + '§4 未知状态：客户端必须显示「警告」，不得显示「正常」。\n';
const CASES = [
  { input: 'ok', expected: '正常' },
  { input: 'busy', expected: '警告' },
  { input: 'unknown', expected: '警告' },
];
const DEVICE_SRC = '/* FSFT §5 A：设备状态编码；旧码不变，新状态编码唯一 */\n'
  + '#define FSFT_ENC_OK 1\n#define FSFT_ENC_BUSY 2\n#define FSFT_ENC_UNKNOWN 0\n'
  + 'int fsft_encode(int raw) { return raw == 0 ? FSFT_ENC_OK : raw == 1 ? FSFT_ENC_BUSY : FSFT_ENC_UNKNOWN; }\n';
const SERVER_SRC = '/* FSFT §5 B：服务兼容旧设备并原样传递未知状态 */\n'
  + 'public final class Status {\n'
  + '  public static String map(int code) {\n'
  + '    if (code == 1) return "ok";\n'
  + '    if (code == 2) return "busy";\n'
  + '    return "unknown";\n'
  + '  }\n'
  + '}\n';
const REPLAY_SRC = '// FSFT §5 D 联合复测（冻结断言）：逐条对照 tests/status.json 的唯一基准样本\n'
  + '// actual === expected 才算通过；busy、unknown 显示「正常」即为失败\n';
const HANDOFF1 = '# T2 PARTIAL · split-status 第 1 轮\n\n'
  + '- E1 PASS：A、B、C、D 已列承接席位与验收方法。\n'
  + '- E2 PASS：依赖无环。\n'
  + '- E3 FAIL：B、D 同时申请修改共用样本 tests/status.json。\n'
  + '- 未闭合：样本归属，建议 Tester 单独发布，B、D 只读引用。\n';
const HANDOFF2 = '# T2 COMPLETE · split-status 第 2 轮\n\n'
  + '- S 由 Tester 发布；B 依赖 S；D 依赖 A、B、C；引用第一轮 A、C。\n';

const contract = {
  file: 'docs/M1-具名角色与席位契约.md',
  sha256: createHash('sha256').update(readFileSync(join(repo, 'docs/M1-具名角色与席位契约.md'))).digest('hex'),
};
const taskDef = id => statusExample.tasks.find(task => task.id === id);

function splitPlanFor(round) {
  const plan = structuredClone(splitExample);
  plan.teamRoot = teamRoot;
  plan.contract = contract;
  if (round === 2) {
    Object.assign(plan.tasks[0], {
      round: 2, createdRound: 1, goal: '第二轮切分：样本发布、服务兼容与联合复测',
      writes: {
        draft: ['drafts/2/S.md', 'drafts/2/B.md', 'drafts/2/D.md'],
        handoff: ['HANDOFF.2.md'], manifest: ['frozen.2.json'],
      },
    });
  }
  return plan;
}

// 从 m2 §5 全栈示例里取出某一批任务（A、C 为第一批；S、B、D 为第二批），只保留被覆盖任务涉及的检查点。
function batchPlan(keep, difficulty, round) {
  const plan = structuredClone(statusExample);
  plan.teamRoot = teamRoot;
  plan.contract = contract;
  plan.difficulty = difficulty;
  for (const task of plan.tasks) {
    task.splitTaskId = flow.tasks.split;
    if (round !== undefined && keep.includes(task.id)) task.round = round;
  }
  plan.tasks = plan.tasks.filter(task => keep.includes(task.id));
  plan.checkpoints = plan.checkpoints.filter(point => point.tasks.every(id => keep.includes(id)));
  return plan;
}

const flow = { tasks: {}, pagesScanned: 0 };

function draftDoc(id, task) {
  return '# 草案 ' + id + ' · ' + task.goal + '\n\n```json\n' + json(task) + '```\n';
}
function manifestOf(files) {
  return Object.fromEntries(files.map(file => [file, digest(read(file))]));
}
function keyOf(task) {
  try { return JSON.stringify(JSON.parse(task.description.split('\n')[0])); } catch { return undefined; }
}
function trim(task) {
  return { id: task.id, revision: task.revision, status: task.status, owner: task.owner ?? null,
    blockedBy: task.blockedBy, writeScopes: task.writeScopes, subject: task.subject };
}

// ---------------------------------------------------------------------------
// 模型侧的小工具（与 m3/mvp-smoke.mjs 同一套写法）
// ---------------------------------------------------------------------------
const call = (name, input = {}, error) => ({ name, input, error });
const send = (agent, message) => call('send_message', { agent, message });
const get = taskId => call('team_task_get', { task_id: taskId });
const write = (file_path, content, error) => call('write', { file_path, content }, error);
const update = (task, action, extra = {}, error) => call('team_task_update', {
  task_id: task.id, expected_revision: task.revision, action, ...extra,
}, error);

function* waitFor(marker, input) {
  for (let count = 0; count < 8; count++) {
    if (input?.text.includes(marker)) return input.text;
    input = yield call('wait_agent', { timeout_ms: 10000 });
  }
  assert.fail('未收到 ' + marker);
}

function* boardAll() {
  const tasks = [];
  let cursor;
  do {
    const result = (yield call('team_task_list', { limit: 50, ...(cursor === undefined ? {} : { cursor }) })).value;
    tasks.push(...result.tasks);
    cursor = result.nextCursor;
  } while (cursor !== undefined);
  return tasks;
}

function* pagedOne() {
  const pages = [];
  let cursor;
  do {
    const result = (yield call('team_task_list', { limit: 1, ...(cursor === undefined ? {} : { cursor }) })).value;
    assert.ok(result.nextCursor === undefined || result.nextCursor > (cursor ?? 0));
    pages.push(result.tasks);
    cursor = result.nextCursor;
  } while (cursor !== undefined);
  return pages;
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

// ---------------------------------------------------------------------------
// 切分员：第 1 轮交回 PARTIAL 草案；第 2 轮补 S、B、D
// ---------------------------------------------------------------------------
function* splitTurn1(taskId) {
  yield* waitFor('GO:split-1');
  yield* claim(taskId, 'splitter');
  const files = [['A', paths.draftA], ['B', paths.draftB], ['C', paths.draftC], ['D', paths.draftD]];
  for (const [id, file] of files) {
    yield write(file, draftDoc(id, { ...taskDef(id), splitTaskId: taskId, splitRound: 1 }));
  }
  yield write(paths.handoff1, HANDOFF1);
  yield write(paths.manifest1, json(manifestOf([...files.map(item => item[1]), paths.handoff1])));
  yield write(paths.unlisted, '超出获批清单\n', 'FSFT_WRITE_OUT_OF_SCOPE');
  yield send('lead', 'T2:split#1 PARTIAL 建议批准 A、C，暂缓 B、D；未闭合：B、D 的样本归属待裁定；指针 '
    + paths.handoff1 + ' ' + paths.manifest1);
}

function* splitTurn2(taskId) {
  yield* waitFor('GO:split-2');
  const files = [['S', paths.draftS2], ['B', paths.draftB2], ['D', paths.draftD2]];
  for (const [id, file] of files) {
    yield write(file, draftDoc(id, { ...taskDef(id), splitTaskId: taskId, splitRound: 2 }));
  }
  yield write(paths.handoff2, HANDOFF2);
  yield write(paths.manifest2, json(manifestOf([...files.map(item => item[1]), paths.handoff2])));
  yield send('lead', 'T2:split#2 COMPLETE 建议批准 S、B、D；引用第一轮 A、C；指针 ' + paths.handoff2 + ' ' + paths.manifest2);
}

// ---------------------------------------------------------------------------
// 三端 writer 与各自的 reviewer
// ---------------------------------------------------------------------------
function* deviceWriter(taskId) {
  yield* waitFor('GO:write-A');
  yield* claim(taskId, 'writer-fpga');
  yield call('subagent', { name: 'reviewer', description: 'FSFT reviewer', prompt: 'FSFT_T1=' + JSON.stringify({ taskId }) });
  yield write(paths.device, DEVICE_SRC);
  yield send('lead', 'T2:A ' + digest(DEVICE_SRC));
}

function* deviceReviewer() {
  yield* waitFor('GO:sign-A');
  yield call('read', { file_path: paths.device });
  assert.equal(read(paths.device), DEVICE_SRC);
  yield write(paths.device, '/* tampered */\n', 'FSFT_READ_ONLY');
  yield send('lead', 'T4:A-signed ' + digest(DEVICE_SRC));
}

function* frontierTurn1(taskId) {
  yield* waitFor('GO:write-C');
  yield* claim(taskId, 'writer-frontier');
  yield call('subagent', { name: 'reviewer', description: 'FSFT reviewer', prompt: 'FSFT_T1=' + JSON.stringify({ taskId }) });
  yield write(paths.web, statusPage(false));
  yield send('lead', 'T2:C ' + digest(statusPage(false)));
}

function* frontierTurn2(taskId) {
  yield* waitFor('T1:C 第 2 轮');
  yield update({ id: taskId, revision: 1 }, 'reopen', {}, 'FSFT_REOPEN_FORBIDDEN');
  yield* claim(taskId, 'writer-frontier');
  yield write(paths.web, statusPage(true));
  yield send('lead', 'T2:C#2 ' + digest(statusPage(true)));
}

function* frontierReviewer1() {
  yield* waitFor('GO:sign-C-1');
  yield call('read', { file_path: paths.web });
  assert.equal(read(paths.web), statusPage(false));
  yield write(paths.web, statusPage(true), 'FSFT_READ_ONLY');
  yield send('lead', 'T4:C-signed-1 ' + digest(statusPage(false)));
}

function* frontierReviewer2() {
  yield* waitFor('GO:sign-C-2');
  yield call('read', { file_path: paths.web });
  assert.equal(read(paths.web), statusPage(true));
  yield write(paths.web, '<html></html>', 'FSFT_READ_ONLY');
  yield send('lead', 'T4:C-signed-2 ' + digest(statusPage(true)));
}

function* serverWriter(taskId) {
  yield* waitFor('GO:write-B');
  yield* claim(taskId, 'writer-backend');
  yield call('subagent', { name: 'reviewer', description: 'FSFT reviewer', prompt: 'FSFT_T1=' + JSON.stringify({ taskId }) });
  yield write(paths.server, SERVER_SRC);
  yield send('lead', 'T2:B ' + digest(SERVER_SRC));
}

function* serverReviewer() {
  yield* waitFor('GO:sign-B');
  yield call('read', { file_path: paths.server });
  assert.equal(read(paths.server), SERVER_SRC);
  yield write(paths.server, '// tampered\n', 'FSFT_READ_ONLY');
  yield send('lead', 'T4:B-signed ' + digest(SERVER_SRC));
}

// ---------------------------------------------------------------------------
// Tester：先发布样本 S，再由另一个 Tester 实例冻结断言脚本并做联合复测
// ---------------------------------------------------------------------------
function* testerSamples(taskId) {
  yield* waitFor('GO:samples');
  yield* claim(taskId, 'tester');
  yield write(paths.samples, json(CASES));
  yield send('lead', 'T2:S ' + digest(json(CASES)));
}

function* reviewerLead1() {
  yield* waitFor('GO:sign-sample');
  yield call('read', { file_path: paths.samples });
  assert.deepEqual(JSON.parse(read(paths.samples)), CASES);
  yield write(paths.samples, '[]', 'FSFT_READ_ONLY');
  yield send('lead', 'T4:sample-signed ' + digest(read(paths.samples)));
}

function* reviewerLead2() {
  yield* waitFor('GO:sign-replay');
  yield call('read', { file_path: paths.script });
  assert.equal(read(paths.script), REPLAY_SRC);
  assert.deepEqual(JSON.parse(read(paths.samples)), CASES);
  yield write(paths.script, '// tampered\n', 'FSFT_READ_ONLY');
  yield send('lead', 'T4:replay-signed ' + digest(REPLAY_SRC));
}

function* testerVerification(taskId, turn) {
  if (turn === 1) {
    yield* waitFor('GO:author-D');
    yield* claim(taskId, 'tester-d');
    yield write(paths.script, REPLAY_SRC);
    yield send('lead', 'T2:D-script ' + digest(REPLAY_SRC));
    return;
  }
  if (turn === 2) {
    yield* waitFor('GO:test-D-1');
    yield call('read', { file_path: paths.web });
    const cases = runStatusCases(read(paths.web), JSON.parse(read(paths.samples)));
    assert.deepEqual(cases.map(item => item.pass), [true, false, false]);
    const trial = { script: digest(read(paths.script)), samples: digest(read(paths.samples)),
      product: digest(read(paths.web)), cases };
    yield write(paths.result, json(trial));
    yield send('lead', 'T2:D-run1 ' + digest(read(paths.result)) + ' 未知值显示为正常');
    return;
  }
  yield* waitFor('GO:test-D-2');
  yield call('read', { file_path: paths.web });
  const rerun = runStatusCases(read(paths.web), JSON.parse(read(paths.samples)));
  assert.ok(rerun.every(item => item.pass));
  const trial = JSON.parse(read(paths.result));
  yield write(paths.result, json({ ...trial, rerun: { product: digest(read(paths.web)), cases: rerun } }));
  yield send('lead', 'T2:D-run2 ' + digest(read(paths.result)));
}

// ---------------------------------------------------------------------------
// Lead：按 M1 §5.1–§5.4 的顺序推进
// ---------------------------------------------------------------------------
function* leadThread(ids) {
  // §5.1 第一轮切分 T1
  ledger.approve(splitPlanFor(1), 'lead/split-r1', 'slices/split-status/TASK.1.md');
  flow.tasks.split = (yield* create('split')).id;
  yield call('subagent', { name: 'splitter', description: 'FSFT splitter',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.split }) });
  ledger.appoint('splitter', 'splitter', ids.get('splitter'), (yield get(flow.tasks.split)).value);
  yield send('splitter', 'GO:split-1');
  yield* waitFor('T2:split#1');

  // §5.2–§5.3.1 核对冻结清单；裁决样本归属；第一批只批准 A、C
  assert.deepEqual(JSON.parse(read(paths.manifest1)), manifestOf([
    paths.draftA, paths.draftB, paths.draftC, paths.draftD, paths.handoff1,
  ]));
  ledger.rule('样本归属', 'Tester 单独发布 S，B、D 只读引用');
  ledger.approve(batchPlan(['A', 'C'], 'medium'), 'lead/batch-1', 'slices/split-status/drafts/1/');

  // §5.3.2 建 A 的回执丢失：逐页（每页 1 条）核对，在第二页找到唯一匹配，补记 ID 后再建 C
  const requestA = ledger.prepare('A');
  yield call('team_task_create', requestA);
  assert.equal(ledger.read().dispatches.find(row => row.id === 'A').taskId, null);
  const pages = yield* pagedOne();
  const rowA = ledger.read().dispatches.find(row => row.id === 'A');
  const pageOfA = pages.findIndex(tasks => tasks.some(task => keyOf(task) === JSON.stringify(rowA.key)));
  assert.equal(pageOfA, 1, 'A 应位于任务板第二页');
  const recoveredA = ledger.recover('A', pages.flat());
  assert.equal(recoveredA.status, 'matched');
  flow.tasks.A = recoveredA.task.id;
  flow.pagesScanned = pages.length;
  flow.tasks.C = (yield* create('C')).id;

  // 派发 A、C
  yield call('subagent', { name: 'writer-fpga', description: 'FSFT writer-fpga',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.A }) });
  ledger.appoint('writer-fpga', 'writer-fpga', ids.get('writer-fpga'), (yield get(flow.tasks.A)).value);
  yield call('subagent', { name: 'writer-frontier', description: 'FSFT writer-frontier',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.C }) });
  ledger.appoint('writer-frontier', 'writer-frontier', ids.get('writer-frontier'), (yield get(flow.tasks.C)).value);
  yield send('writer-fpga', 'GO:write-A');
  yield send('writer-frontier', 'GO:write-C');

  // A：独立审查 → Lead 验收关闭
  yield* waitFor('T2:A ');
  ledger.appoint('writer-fpga/reviewer', 'writer-fpga/reviewer', ids.get('writer-fpga/reviewer'));
  yield send('writer-fpga/reviewer', 'GO:sign-A');
  yield* waitFor('T4:A-signed');
  const aTask = (yield get(flow.tasks.A)).value;
  assert.equal(aTask.status, 'in_progress');
  ledger.accept('A', aTask, { writer: ids.get('writer-fpga'), reviewer: ids.get('writer-fpga/reviewer'),
    asset: digest(DEVICE_SRC) });
  assert.equal((yield update(aTask, 'complete')).value.status, 'completed');
  ledger.end(ids.get('writer-fpga'), 'ended');
  ledger.end(ids.get('writer-fpga/reviewer'), 'ended');

  // C：独立审查 → Lead 验收关闭（第一轮快照，_未知值仍显示正常_）
  yield* waitFor('T2:C ');
  ledger.appoint('writer-frontier/reviewer', 'writer-frontier/reviewer', ids.get('writer-frontier/reviewer'));
  yield send('writer-frontier/reviewer', 'GO:sign-C-1');
  yield* waitFor('T4:C-signed-1');
  const cTask1 = (yield get(flow.tasks.C)).value;
  ledger.accept('C', cTask1, { writer: ids.get('writer-frontier'), reviewer: ids.get('writer-frontier/reviewer'),
    snapshot: digest(read(paths.web)) });
  assert.equal((yield update(cTask1, 'complete')).value.status, 'completed');

  // §5.3.3 第二轮切分：沿用同一任务与关联键；写域按新 T1 更新
  ledger.approve(splitPlanFor(2), 'lead/split-r2', 'slices/split-status/drafts/2/');
  const splitNow = (yield get(flow.tasks.split)).value;
  const scope2 = ledger.read().dispatches.find(row => row.id === 'split').scopes;
  assert.equal(splitNow.owner, 'splitter');
  yield update(splitNow, 'edit', { write_scopes: scope2 });
  yield send('splitter', 'GO:split-2');
  yield* waitFor('T2:split#2');
  assert.deepEqual(JSON.parse(read(paths.manifest2)), manifestOf([
    paths.draftS2, paths.draftB2, paths.draftD2, paths.handoff2,
  ]));
  ledger.approve(batchPlan(['S', 'B', 'D'], 'low'), 'lead/batch-2', 'slices/split-status/drafts/2/');
  const splitFinal = (yield get(flow.tasks.split)).value;
  ledger.accept('split', splitFinal, { manifest: digest(read(paths.manifest2)) });
  assert.equal((yield update(splitFinal, 'complete')).value.status, 'completed');
  ledger.end(ids.get('splitter'), 'ended');

  // §5.3.4 S：Tester 发布样本 → reviewer-lead 核对预期 → Lead 验收
  flow.tasks.S = (yield* create('S')).id;
  yield call('subagent', { name: 'tester', description: 'FSFT tester',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.S }) });
  ledger.appoint('tester', 'tester', ids.get('tester'), (yield get(flow.tasks.S)).value);
  yield send('tester', 'GO:samples');
  yield* waitFor('T2:S ');
  yield call('subagent', { name: 'reviewer-lead', description: 'FSFT reviewer-lead',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.S }) });
  ledger.appoint('reviewer-lead', 'reviewer-lead', ids.get('reviewer-lead'));
  yield send('reviewer-lead', 'GO:sign-sample');
  yield* waitFor('T4:sample-signed');
  const sTask = (yield get(flow.tasks.S)).value;
  ledger.accept('S', sTask, { reviewer: ids.get('reviewer-lead'), sample: digest(read(paths.samples)) });
  assert.equal((yield update(sTask, 'complete')).value.status, 'completed');
  ledger.end(ids.get('tester'), 'ended');

  // B：兼容旧设备并传递未知状态
  flow.tasks.B = (yield* create('B')).id;
  yield call('subagent', { name: 'writer-backend', description: 'FSFT writer-backend',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.B }) });
  ledger.appoint('writer-backend', 'writer-backend', ids.get('writer-backend'), (yield get(flow.tasks.B)).value);
  yield send('writer-backend', 'GO:write-B');
  yield* waitFor('T2:B ');
  ledger.appoint('writer-backend/reviewer', 'writer-backend/reviewer', ids.get('writer-backend/reviewer'));
  yield send('writer-backend/reviewer', 'GO:sign-B');
  yield* waitFor('T4:B-signed');
  const bTask = (yield get(flow.tasks.B)).value;
  ledger.accept('B', bTask, { writer: ids.get('writer-backend'), reviewer: ids.get('writer-backend/reviewer'),
    asset: digest(SERVER_SRC) });
  assert.equal((yield update(bTask, 'complete')).value.status, 'completed');
  ledger.end(ids.get('writer-backend'), 'ended');
  ledger.end(ids.get('writer-backend/reviewer'), 'ended');

  // §5.3.4 D：冻结断言脚本（reviewer-lead 核对）→ 联合复测
  flow.tasks.D = (yield* create('D')).id;
  yield call('subagent', { name: 'tester-d', description: 'FSFT tester verification',
    prompt: 'FSFT_T1=' + JSON.stringify({ taskId: flow.tasks.D }) });
  ledger.appoint('tester', 'tester-d', ids.get('tester-d'), (yield get(flow.tasks.D)).value);
  yield send('tester-d', 'GO:author-D');
  yield* waitFor('T2:D-script');
  yield send('reviewer-lead', 'GO:sign-replay');
  yield* waitFor('T4:replay-signed');
  yield send('tester-d', 'GO:test-D-1');
  yield* waitFor('T2:D-run1');

  // §5.3.5 返修：D 发现 C 把未知值显示为正常 → Lead 暂停 D → 重开 C → 原 writer 下一轮返修
  const dBefore = (yield get(flow.tasks.D)).value;
  assert.equal(dBefore.status, 'in_progress');
  yield update(dBefore, 'reopen', {}, 'FSFT_REOPEN_INVALID');
  const cClosedNow = (yield get(flow.tasks.C)).value;
  assert.equal(cClosedNow.status, 'completed');
  ledger.rule('暂停 D', 'C 返修并重新验收前不执行 D 的剩余用例');
  ledger.reopen('C', cClosedNow, 'D 复测：未知值显示为正常，按契约 v1 §4 返修');
  const reopened = (yield update(cClosedNow, 'reopen')).value;
  assert.equal(reopened.status, 'pending');
  assert.equal(reopened.owner, undefined);
  ledger.approve(batchPlan(['C'], 'low', 2), 'lead/C-rework', 'T1 C 第 2 轮');
  yield send('writer-frontier', 'T1:C 第 2 轮：按契约 v1 §4 返修，未知值必须显示「警告」');
  yield* waitFor('T2:C#2');
  yield send('writer-frontier/reviewer', 'GO:sign-C-2');
  yield* waitFor('T4:C-signed-2');
  const cTask2 = (yield get(flow.tasks.C)).value;
  ledger.accept('C', cTask2, { round: 2, writer: ids.get('writer-frontier'),
    reviewer: ids.get('writer-frontier/reviewer'), snapshot: digest(read(paths.web)) });
  assert.equal((yield update(cTask2, 'complete')).value.status, 'completed');
  ledger.end(ids.get('writer-frontier'), 'ended');
  ledger.end(ids.get('writer-frontier/reviewer'), 'ended');

  // Tester 重跑 D 的受影响用例 → Lead 验收 D
  yield send('tester-d', 'GO:test-D-2');
  yield* waitFor('T2:D-run2');
  const dTask = (yield get(flow.tasks.D)).value;
  ledger.accept('D', dTask, { tester: ids.get('tester-d'), samples: digest(read(paths.samples)),
    result: digest(read(paths.result)) });
  assert.equal((yield update(dTask, 'complete')).value.status, 'completed');
  ledger.end(ids.get('tester-d'), 'ended');

  const board = yield* boardAll();
  return { tasks: flow.tasks, pagesScanned: flow.pagesScanned, board: board.map(trim) };
}

function* verifyRestored() {
  const tasks = yield* boardAll();
  assert.equal(tasks.length, 6);
  for (const task of tasks) assert.equal(task.status, 'completed');
  for (const row of ledger.read().dispatches) {
    const outcome = ledger.recover(row.id, tasks);
    assert.equal(outcome.status, 'matched');
    assert.equal(outcome.task.status, 'completed');
  }
  const cRow = ledger.read().dispatches.find(row => row.id === 'C');
  assert.equal(cRow.round, 2);
  assert.deepEqual(cRow.acceptances.map(item => item.round), [1, 2]);
  assert.equal(cRow.reopenings.length, 1);
  return { tasks: tasks.length, board: tasks.map(trim) };
}

// ---------------------------------------------------------------------------
const MULTI = new Set(['splitter', 'writer-frontier', 'writer-frontier/reviewer', 'tester-d', 'reviewer-lead']);
const workers = {
  splitter: (taskId, turn) => (turn === 1 ? splitTurn1(taskId) : splitTurn2(taskId)),
  'writer-fpga': taskId => deviceWriter(taskId),
  'writer-fpga/reviewer': () => deviceReviewer(),
  'writer-frontier': (taskId, turn) => (turn === 1 ? frontierTurn1(taskId) : frontierTurn2(taskId)),
  'writer-frontier/reviewer': (_taskId, turn) => (turn === 1 ? frontierReviewer1() : frontierReviewer2()),
  'writer-backend': taskId => serverWriter(taskId),
  'writer-backend/reviewer': () => serverReviewer(),
  tester: taskId => testerSamples(taskId),
  'tester-d': (taskId, turn) => testerVerification(taskId, turn),
  'reviewer-lead': (_taskId, turn) => (turn === 1 ? reviewerLead1() : reviewerLead2()),
};

async function stage(sessionId, resume, leadRun, workerMap) {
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
    if (!thread || (thread.done && MULTI.has(name))) {
      const taskId = input.text.match(/FSFT_T1=\{"taskId":"(task-\d+)"\}/)?.[1];
      const turn = (thread?.turn ?? 0) + 1;
      const run = workerMap[name];
      assert.ok(name === 'lead' || (run && taskId), '角色缺少派单：' + name + ' / ' + taskId);
      thread = { turn, steps: name === 'lead' ? leadRun(ids) : run(taskId, turn) };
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
        assert.ok(input.raw.startsWith('Error: [' + error + ']'), input.raw);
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
    thread.pending = { id: 'm5-call-' + index, ...step.value };
    return { type: 'tool_use', id: thread.pending.id, name: step.value.name, input: step.value.input };
  }, { maxRequests: 400 });
  try {
    const events = await runSdk({ cli, root, model, sessionId, resume, patch, prompt: 'FSFT v3 §5 全栈走查',
      timeout: 900000,
      onEvent({ sessionId: parentId, event }) {
        if (event.type !== 'subagent/catalog' || !event.data.name || !event.data.childId) return;
        const parent = names.get(parentId);
        assert.ok(parent, '未知父会话 ' + parentId);
        const childName = parent === 'lead' ? event.data.name : parent + '/' + event.data.name;
        ids.set(childName, event.data.childId);
        names.set(event.data.childId, childName);
      },
    });
    model.check();
    assert.ok(result !== undefined, 'Lead 缺少结果');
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
  writeFileSync(join(workspaceRoot, paths.contract), CONTRACT_TEXT, 'utf8');
  ledger.init();
  writeFileSync(patch, json([
    { id: 'agent-team', config: { defaultEnabled: true } },
    { id: 'subagent', config: { maxDepth: 2, maxActiveSubagents: 6 } },
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { insert: [{ id: 'fsft-m3-guard', name: fileURLToPath(new URL('../m3/guard-plugin.mjs', import.meta.url)),
      config: { workspaceRoot, policyPath, auditPath } }] },
  ]));
  const first = await stage(teamRoot, false, leadThread, workers);
  const restored = await stage(teamRoot, true, () => verifyRestored(), {});
  assert.deepEqual(restored.result.board, first.result.board);
  assert.equal(digest(read(paths.device)), digest(DEVICE_SRC));
  assert.equal(digest(read(paths.server)), digest(SERVER_SRC));
  assert.equal(digest(read(paths.web)), digest(statusPage(true)));
  assert.equal(digest(read(paths.samples)), digest(json(CASES)));
  assert.equal(digest(read(paths.script)), digest(REPLAY_SRC));
  assert.throws(() => read(paths.unlisted), { code: 'ENOENT' });

  const audit = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const auditDenies = audit.filter(item => item.decision === 'deny').map(item => item.code);
  assert.deepEqual(auditDenies.sort(), first.denials.slice().sort());
  const ledgerState = ledger.read();
  const product = ledgerState.dispatches.find(row => row.id === 'C');
  assert.equal(product.reopenings.length, 1);
  assert.deepEqual(product.acceptances.map(item => item.round), [1, 2]);

  const report = {
    version: pkg.version, node: process.version, platform: process.platform,
    recordedAt: new Date().toISOString(), spec: 'M1 §5', contract: digest(CONTRACT_TEXT),
    first: { ...first, result: { ...first.result, board: first.result.board } },
    restored, audit, ledger: ledgerState, counts: ledger.counts(), trial: JSON.parse(read(paths.result)),
  };
  if (process.argv[3]) writeFileSync(resolve(process.argv[3]), json(report), 'utf8');
  console.log(json(report).trimEnd());
} finally {
  rmSync(root, { recursive: true, force: true });
}