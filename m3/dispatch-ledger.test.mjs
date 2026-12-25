import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dispatchLedger, sameDispatch } from './dispatch-ledger.mjs';
import { splitPlan, statusPlan } from './mvp-status.mjs';
import splitExample from '../m2/examples/split.json' with { type: 'json' };
import statusExample from '../m2/examples/status.json' with { type: 'json' };

function batch(teamRoot, splitTaskId, keep) {
  const plan = structuredClone(statusExample);
  plan.teamRoot = teamRoot;
  for (const task of plan.tasks) task.splitTaskId = splitTaskId;
  plan.tasks = plan.tasks.filter(task => keep.includes(task.id));
  plan.checkpoints = plan.checkpoints.filter(point => point.tasks.every(id => keep.includes(id)));
  if (plan.difficulty === undefined && keep.some(id => ['A', 'B', 'C'].includes(id))) plan.difficulty = 'low';
  return plan;
}

const root = mkdtempSync(join(tmpdir(), 'fsft-dispatch-test-'));
const repo = fileURLToPath(new URL('../', import.meta.url));
after(() => rmSync(root, { recursive: true, force: true }));

test('Lead approval freezes a split and prepared tasks cannot be created twice', () => {
  const ledger = dispatchLedger(join(root, 'ledger.json'), 'team-test', repo);
  ledger.init();
  const split = ledger.approve(splitPlan('team-test'), 'approval-1', 'splitter T1');
  assert.equal(split.tasks.length, 1);
  assert.throws(() => ledger.prepare('C'), /派单未获批/);
  assert.throws(() => ledger.approve(splitPlan('another-team'), 'approval-2', 'wrong root'), /Team 根/);
  const request = ledger.prepare('split');
  assert.equal(ledger.recover('split', []).status, 'unknown');
  assert.throws(() => ledger.prepare('split'), /先恢复对账/);
  assert.equal(ledger.recover('split', [{ id: 'task-1', ...request, status: 'pending', blockedBy: request.blocked_by,
    writeScopes: request.write_scopes }]).status, 'matched');
  const splitTask = { id: 'task-1', ...request, status: 'in_progress', owner: 'splitter', blockedBy: [],
    writeScopes: request.write_scopes, revision: 2 };
  ledger.appoint('splitter', 'splitter', 'instance-splitter', splitTask);
  ledger.accept('split', splitTask, { frozen: 'sha256' });
  const plan = statusPlan('team-test', 'task-1');
  ledger.approve(plan, 'approval-3', 'frontier T1');
  assert.throws(() => ledger.appoint('writer-frontier', 'writer-frontier', 'unbound', {
    id: 'task-99', status: 'pending', writeScopes: ['web/status.html'], blockedBy: [],
  }), /席位或任务/);
});

test('Recovery blocks duplicate or edited task rows and exact comparison includes all fields', () => {
  const ledger = dispatchLedger(join(root, 'recovery.json'), 'team-recovery', repo);
  ledger.init();
  ledger.approve(splitPlan('team-recovery'), 'approval-1', 'splitter T1');
  const request = ledger.prepare('split');
  const row = { id: 'task-5', ...request, status: 'pending', blockedBy: request.blocked_by,
    writeScopes: request.write_scopes };
  assert.equal(ledger.recover('split', [row, { ...row, id: 'task-6' }]).status, 'blocked');
  assert.equal(ledger.recover('split', [{ ...row, writeScopes: ['slices/other'] }]).status, 'blocked');
  assert.equal(ledger.recover('split', [row]).status, 'matched');
  assert.equal(sameDispatch(ledger.read().dispatches[0], row), true);
  assert.equal(sameDispatch(ledger.read().dispatches[0], { ...row, revision: 2 }), true);
  assert.equal(sameDispatch(ledger.read().dispatches[0], { ...row, description: 'edited' }), false);
});

test('分批批准、后续轮次批准、重开返修与 Lead 操作计数', () => {
  const teamRoot = 'team-rounds';
  const ledger = dispatchLedger(join(root, 'rounds.json'), teamRoot, repo);
  ledger.init();
  ledger.approve(splitPlan(teamRoot), 'approval-split-r1', 'splitter T1 r1');
  const splitRequest = ledger.prepare('split');
  assert.equal(ledger.recover('split', [{ id: 'task-42', ...splitRequest, status: 'pending',
    blockedBy: splitRequest.blocked_by, writeScopes: splitRequest.write_scopes }]).status, 'matched');
  const splitTask = { id: 'task-42', ...splitRequest, status: 'in_progress', owner: 'splitter',
    blockedBy: [], writeScopes: splitRequest.write_scopes, revision: 2 };
  ledger.appoint('splitter', 'splitter', 'instance-splitter', splitTask);

  // §5.3.1：切分任务仍 in_progress（T2 PARTIAL）时即可批准第一批执行草案 A、C。
  ledger.approve(batch(teamRoot, 'task-42', ['A', 'C']), 'approval-batch-1', 'drafts/1');
  const cRequest = ledger.prepare('C');
  assert.deepEqual(cRequest.blocked_by, []); // 切分任务尚未验收，执行单不挂切分前置
  assert.equal(ledger.recover('C', [{ id: 'task-73', ...cRequest, status: 'pending',
    blockedBy: cRequest.blocked_by, writeScopes: cRequest.write_scopes }]).status, 'matched');
  const cTask = { id: 'task-73', ...cRequest, status: 'in_progress', owner: 'writer-frontier',
    blockedBy: cRequest.blocked_by, writeScopes: cRequest.write_scopes, revision: 3 };
  ledger.appoint('writer-frontier', 'writer-frontier', 'instance-frontier', cTask);
  ledger.accept('C', cTask, { snapshot: 'v1' });
  assert.throws(() => ledger.accept('C', { ...cTask, revision: 4 }, { snapshot: 'v1b' }), /关单证据无法与派单对账/);

  // §5.3.3：第二轮切分沿用同一任务与关联键，只推进轮次和新一轮写域。
  const round2 = structuredClone(splitExample);
  round2.teamRoot = teamRoot;
  Object.assign(round2.tasks[0], { round: 2, createdRound: 1, goal: '第二轮切分：样本、服务兼容与联合复测',
    writes: { draft: ['drafts/2/S.md', 'drafts/2/B.md', 'drafts/2/D.md'], handoff: ['HANDOFF.2.md'],
      manifest: ['frozen.2.json'] } });
  ledger.approve(round2, 'approval-split-r2', 'splitter T1 r2');
  const splitRow = ledger.read().dispatches.find(row => row.id === 'split');
  assert.deepEqual(splitRow.rounds.map(item => item.round), [1, 2]);
  assert.deepEqual(splitRow.scopes, ['slices/split-status/drafts/2/S.md', 'slices/split-status/drafts/2/B.md',
    'slices/split-status/drafts/2/D.md', 'slices/split-status/HANDOFF.2.md', 'slices/split-status/frozen.2.json']);
  assert.equal(sameDispatch(splitRow, { ...splitTask, writeScopes: splitTask.writeScopes }), false);

  // 切分任务验收关闭后建的第二批执行单：把它挂为前置，且可引用早先批次的 A、B、C。
  ledger.accept('split', { ...splitTask, writeScopes: splitRow.scopes, revision: 4 }, { frozen: 'r2' });
  ledger.approve(batch(teamRoot, 'task-42', ['S', 'B', 'D']), 'approval-batch-2', 'drafts/2');
  const sRequest = ledger.prepare('S');
  assert.deepEqual(sRequest.blocked_by, ['task-42']);
  assert.equal(ledger.recover('S', [{ id: 'task-90', ...sRequest, status: 'pending',
    blockedBy: sRequest.blocked_by, writeScopes: sRequest.write_scopes }]).status, 'matched');
  assert.deepEqual(ledger.prepare('B').blocked_by, ['task-42', 'task-90']);

  // §5.3.5：Lead 重开已验收关闭的 C，原 writer 在下一轮返修后重新验收。
  const cClosed = { ...cTask, status: 'completed', revision: 4 };
  assert.throws(() => ledger.reopen('C', cTask, '未关闭'), /重开须针对已验收关闭的派单/);
  assert.deepEqual(ledger.reopen('C', cClosed, 'D 复测发现未知值显示为正常'), { id: 'C', round: 2 });
  assert.throws(() => ledger.accept('C', { ...cTask, revision: 6 }, { snapshot: 'v2' }), /关单证据无法与派单对账/);
  const rework = batch(teamRoot, 'task-42', ['C']);
  rework.tasks[0].round = 2;
  ledger.approve(rework, 'approval-C-rework', 'T1 C 第 2 轮');
  assert.throws(() => ledger.approve(rework, 'approval-C-again', '重复轮次'), /已批准任务/);
  const cRework = { ...cTask, revision: 6 };
  ledger.accept('C', cRework, { snapshot: 'v2' });
  const cRow = ledger.read().dispatches.find(row => row.id === 'C');
  assert.equal(cRow.acceptance.revision, 6);
  assert.deepEqual(cRow.acceptances.map(item => [item.round, item.revision]), [[1, 3], [2, 6]]);
  assert.equal(cRow.round, 2);

  ledger.rule('样本归属', 'Tester 单独发布 S，B、D 只读引用');
  assert.throws(() => ledger.rule('', 'x'), /裁决须有主题与结论/);
  assert.deepEqual(ledger.counts(), { batchApprovals: 5, extraRulings: 1, t1Sends: 8 });
});
