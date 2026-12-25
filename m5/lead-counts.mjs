#!/usr/bin/env node
// M5 · 批量 Lead 操作计数（M1 §6.1）。
// 用同一批 20 个只读共用样本的常规任务，分别在两种情形下统计：
//   甲：项目规则已指定样本维护者，Splitter 引用归属规则排好顺序 → Lead 批准一次，样本归属裁决为零；
//   乙：项目规则未指定维护者，第一轮草案 E3 FAIL → Lead 额外裁决一次，第二轮切分后才批准执行批次。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchLedger } from '../m3/dispatch-ledger.mjs';
import { splitPlan } from '../m3/mvp-status.mjs';
import splitExample from '../m2/examples/split.json' with { type: 'json' };

const repo = fileURLToPath(new URL('../', import.meta.url));
const CONTRACT = 'docs/M1-具名角色与席位契约.md';
const COUNT = 20;
const contract = {
  file: CONTRACT,
  sha256: createHash('sha256').update(readFileSync(join(repo, CONTRACT))).digest('hex'),
};
const pad = index => String(index).padStart(2, '0');

function splitRound2Plan(teamRoot) {
  const plan = structuredClone(splitExample);
  plan.teamRoot = teamRoot;
  plan.contract = contract;
  Object.assign(plan.tasks[0], {
    round: 2, createdRound: 1, goal: '第二轮切分：样本由维护者发布，常规任务只读引用',
    writes: { draft: ['drafts/2/S.md', 'drafts/2/P.md'], handoff: ['HANDOFF.2.md'], manifest: ['frozen.2.json'] },
  });
  return plan;
}

function regularPlan(teamRoot, splitTaskId, splitRound) {
  const bindings = { samples: 'tester', check: 'writer-frontier/reviewer', 'sample-check': 'reviewer-lead' };
  for (let index = 1; index <= COUNT; index++) bindings['p' + pad(index)] = 'writer-frontier';
  const sample = {
    id: 'S', assignee: 'samples', splitTaskId, splitRound, round: 1, testScope: 'integration',
    section: '§5.3 第三项', goal: '发布唯一基准样本', dependsOn: [], budgetSteps: 6,
    stop: '预期值缺少契约依据时暂停', writes: { test: ['tests/status.json'] },
    acceptance: ['已签核样本覆盖新、旧和未知三种输入'], evidence: 'tests/status.json',
  };
  const regular = [];
  for (let index = 1; index <= COUNT; index++) {
    const id = 'P' + pad(index);
    regular.push({
      id, assignee: 'p' + pad(index), splitTaskId, splitRound, round: 1, section: '§6 常规任务',
      goal: '只读引用已指定维护者的冻结样本', dependsOn: ['S'], budgetSteps: 8,
      stop: '样本归属出现争议时暂停', writes: { product: ['modules/' + id.toLowerCase() + '.txt'] },
      acceptance: ['产物按冻结样本通过'], evidence: 'tests/' + id.toLowerCase() + '.log',
    });
  }
  const checkpoints = [
    { tasks: ['S'], when: '样本发布前', evidence: 'tests/status.json', signer: 'sample-check',
      pass: '样本与预期逐条核对' },
    ...regular.map(task => ({ tasks: [task.id], when: '验收前', evidence: task.evidence, signer: 'check',
      pass: '产物引用冻结样本' })),
  ];
  return {
    version: 1, teamRoot, batchId: 'batch-regular', contract, bindings, difficulty: 'low',
    tasks: [sample, ...regular], checkpoints,
  };
}

function createTask(ledger, id, prefix) {
  const request = ledger.prepare(id);
  const taskId = prefix + '-' + id;
  const recovered = ledger.recover(id, [{
    id: taskId, subject: request.subject, description: request.description,
    writeScopes: request.write_scopes, blockedBy: request.blocked_by, status: 'pending',
  }]);
  assert.equal(recovered.status, 'matched');
  return taskId;
}

function ruleAssigned(root) {
  const teamRoot = 'team-rule-assigned';
  const ledger = dispatchLedger(join(root, 'rule-assigned.json'), teamRoot, repo);
  ledger.init();
  ledger.approve(splitPlan(teamRoot), 'lead/split-r1', 'slices/split-status/TASK.1.md');
  const splitTaskId = createTask(ledger, 'split', 'task');
  const plan = regularPlan(teamRoot, splitTaskId, 1);
  ledger.approve(plan, 'lead/batch-regular', 'slices/split-status/frozen.1.json');
  const sent = plan.tasks.map(task => createTask(ledger, task.id, 'task'));
  return { counts: ledger.counts(), approvedInBatches: [plan.tasks.length], tasksCreated: sent.length,
    splitTaskId, created: sent.length };
}

function rulingRequired(root) {
  const teamRoot = 'team-ruling-required';
  const ledger = dispatchLedger(join(root, 'ruling-required.json'), teamRoot, repo);
  ledger.init();
  ledger.approve(splitPlan(teamRoot), 'lead/split-r1', 'slices/split-status/TASK.1.md');
  const splitTaskId = createTask(ledger, 'split', 'task');
  // 第一轮草案里 20 个常规任务都申请写共用样本 tests/status.json，E3 FAIL，未批准。
  ledger.rule('样本归属', 'Tester 单独发布 S，20 个常规任务只读引用');
  ledger.approve(splitRound2Plan(teamRoot), 'lead/split-r2', 'slices/split-status/drafts/2/');
  const plan = regularPlan(teamRoot, splitTaskId, 2);
  ledger.approve(plan, 'lead/batch-regular', 'slices/split-status/frozen.2.json');
  const sent = plan.tasks.map(task => createTask(ledger, task.id, 'task'));
  return { counts: ledger.counts(), approvedInBatches: [1, 1, plan.tasks.length],
    tasksCreated: sent.length, splitTaskId, created: sent.length };
}

const root = mkdtempSync(join(tmpdir(), 'fsft-m5-counts-'));
try {
  const rule = ruleAssigned(root);
  const ruling = rulingRequired(root);
  assert.deepEqual(rule.counts, { batchApprovals: 2, extraRulings: 0, t1Sends: 1 + COUNT + 1 });
  assert.deepEqual(ruling.counts, { batchApprovals: 3, extraRulings: 1, t1Sends: 2 + COUNT + 1 });
  const report = {
    version: 'm5-lead-counts', node: process.version, platform: process.platform,
    recordedAt: new Date().toISOString(), regularTasks: COUNT,
    definitions: {
      batchApprovals: '台账 approvals 条数：每次 Lead 批准（一个或多个 T1 的结构）记 1 次',
      extraRulings: '台账 rulings 条数：Lead 在批次批准之外单独作出的裁决记 1 次',
      t1Sends: '台账 approvals 里获批的 T1 条数（切分轮次与执行单各按 1 条计，返修新轮另计）',
    },
    scenarios: { ruleAssigned: rule, rulingRequired: ruling },
  };
  if (process.argv[2]) writeFileSync(resolve(process.argv[2]), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}