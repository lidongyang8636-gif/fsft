#!/usr/bin/env node
// M2.1: offline checks only. The caller supplies one Team's planned bindings.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import registry from './roles.json' with { type: 'json' };

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function object(value, label) {
  check(value && typeof value === 'object' && !Array.isArray(value), label + ' 必须是对象');
}

function fields(value, allowed, label) {
  object(value, label);
  for (const key of Object.keys(value)) {
    check(allowed.includes(key), label + ' 未知字段 ' + key);
  }
}

function text(value, label) {
  check(typeof value === 'string' && value.trim() && value === value.trim() && !/[\x00-\x1f]/u.test(value),
    label + ' 必须为非空单行文本');
  return value;
}

function positive(value, label) {
  check(Number.isSafeInteger(value) && value > 0, label + ' 必须为正整数');
}

function strings(values, label, allowEmpty = false) {
  check(Array.isArray(values) && (allowEmpty || values.length), label + ' 缺少列表项');
  for (const value of values) text(value, label);
  check(new Set(values).size === values.length, label + ' 存在重复项');
  return values;
}

// Contract paths use portable, workspace-relative file names, including on Windows.
function filePath(value) {
  for (const part of text(value, '路径').split('/')) {
    check(part && !/[\\:*?"<>|]/u.test(part) && !/[. ]$/u.test(part)
      && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part), '非法相对路径 ' + value);
  }
  return value;
}

function verifyContract(contract, root) {
  fields(contract, ['file', 'sha256'], 'contract');
  check(/^[a-f0-9]{64}$/u.test(text(contract.sha256, 'contract.sha256')), 'contract.sha256 格式错误');
  const base = realpathSync(root);
  const file = realpathSync(resolve(base, filePath(contract.file)));
  const local = relative(base, file);
  check(!isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep), '契约超出工作区');
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  check(digest === contract.sha256, '契约内容已变化，请复核冻结版本');
}

function roleOf(seat) {
  check(Object.hasOwn(registry.seats, seat), '未注册席位 ' + seat);
  return registry.seats[seat];
}

function reviewScope(task, seat, role) {
  if (role === 'writer') return seat;
  if (role !== 'tester') return undefined;
  const scope = text(task.testScope, task.id + '.testScope');
  check(scope === 'integration' || roleOf(scope) === 'writer', task.id + ' 测试范围须为实现席位或 integration');
  return scope;
}

function writeFiles(task, role) {
  const allowed = registry.roles[role].writes;
  fields(task.writes, allowed, task.id + ' ' + role + '.writes');
  const files = [];
  const split = role === 'splitter';
  if (split) {
    filePath(task.directory);
    check(Object.keys(task.writes).length === allowed.length, '切分单必须列出草案、交接书和冻结清单');
  }
  for (const [kind, paths] of Object.entries(task.writes)) {
    for (const path of strings(paths, task.id + '.writes.' + kind)) {
      filePath(path);
      if (split) {
        const round = task.round;
        if (kind === 'draft') {
          check(path.startsWith('drafts/' + round + '/') && path.endsWith('.md'), '草案须在本轮 drafts 目录');
        } else {
          const expected = kind === 'handoff' ? 'HANDOFF.' + round + '.md' : 'frozen.' + round + '.json';
          check(path === expected, '本轮切分文件应为 ' + expected);
        }
      }
      files.push(split ? task.directory + '/' + path : path);
    }
  }
  return files;
}

function creationKey(plan, task, role) {
  const hash = plan.contract.sha256;
  if (role === 'splitter') {
    check(task.id === 'split', '首张切分任务的编号必须为 split');
    // The creation round stays fixed on a repair, even as the execution round advances.
    const first = task.createdRound === undefined ? 1 : task.createdRound;
    positive(first, 'createdRound');
    check(first <= task.round, '创建轮次晚于执行轮次');
    return ['split', plan.batchId, first, 'split', hash];
  }
  text(task.splitTaskId, task.id + '.splitTaskId');
  positive(task.splitRound, task.id + '.splitRound');
  return ['draft', task.splitTaskId, task.splitRound, task.id, hash];
}

// approved：本队台账里已获批的派单编号；分批批准时，后一批的前置可以指向早先批次的任务。
function orderTasks(tasks, approved = new Set()) {
  const pending = new Map(tasks);
  const ordered = [];
  for (const task of tasks.values()) {
    for (const id of task.dependsOn) check(tasks.has(id) || approved.has(id), task.id + ' 缺少前置任务 ' + id);
  }
  while (pending.size) {
    const before = pending.size;
    for (const [id, task] of pending) {
      if (task.dependsOn.some(parent => pending.has(parent))) continue;
      ordered.push(task);
      pending.delete(id);
    }
    check(pending.size < before, '存在循环依赖，受阻任务 ' + [...pending.keys()].join(', '));
  }
  return ordered;
}

function reviewPlan(plan, tasks, bindings) {
  const seats = new Set([...tasks.values()].map(task => task.seat));
  const fullStack = seats.has('writer-backend') && seats.has('writer-frontier');
  const { reviewRounds = [], checkpoints = [] } = plan;
  const rounds = strings(reviewRounds, 'reviewRounds', true);
  if (fullStack || seats.has('writer-fpga') || rounds.length) {
    check(JSON.stringify(rounds) === JSON.stringify(registry.reviewRounds), '需要结构、红队、证据三轮独立审查');
  }
  check(Array.isArray(checkpoints), 'checkpoints 必须为数组');
  const covered = new Set();
  for (const point of checkpoints) {
    fields(point, ['tasks', 'when', 'evidence', 'signer', 'pass'], 'checkpoint');
    for (const key of ['when', 'evidence', 'signer', 'pass']) text(point[key], 'checkpoint.' + key);
    const signer = bindings.get(point.signer);
    check(signer, '未绑定签核者 ' + point.signer);
    for (const id of strings(point.tasks, 'checkpoint.tasks')) {
      const task = tasks.get(id);
      check(task, '检查点引用未知任务 ' + id);
      const local = task.scope && signer === task.scope + '/reviewer';
      check(signer === 'reviewer-lead' || local, id + ' 签核者必须为独立的本端或全局审查员');
      if (task.role === 'tester' && task.scope !== 'integration') {
        check(local, id + ' 端内测试资产须由对应端 reviewer 签核');
      }
      covered.add(id);
    }
  }
  for (const task of tasks.values()) {
    if (task.role === 'writer' || task.role === 'tester') {
      check(covered.has(task.id), task.id + ' 缺少检查点');
    }
  }
  const warnings = [];
  if (plan.difficulty !== undefined) {
    check(typeof plan.difficulty === 'string' && Object.hasOwn(registry.suggestedCheckpoints, plan.difficulty), '未知 difficulty');
  }
  if (!fullStack && (seats.has('writer-backend') || seats.has('writer-frontier'))) {
    check(plan.difficulty, '单端任务须声明 difficulty');
    const suggested = registry.suggestedCheckpoints[plan.difficulty];
    const count = checkpoints.filter(point => point.tasks.some(id => tasks.get(id).role === 'writer')).length;
    if (count !== suggested) warnings.push('单端检查点建议数量：' + suggested);
  }
  return warnings;
}

const common = ['id', 'assignee', 'round', 'section', 'goal', 'budgetSteps', 'stop',
  'dependsOn', 'writes', 'acceptance', 'evidence'];

export function validate(plan, root = process.cwd(), approved = []) {
  fields(plan, ['version', 'teamRoot', 'batchId', 'contract', 'bindings', 'tasks',
    'reviewRounds', 'checkpoints', 'difficulty'], '批次');
  check(plan.version === registry.version, '不支持的契约格式版本');
  text(plan.teamRoot, 'teamRoot');
  text(plan.batchId, 'batchId');
  verifyContract(plan.contract, root);
  object(plan.bindings, 'bindings');
  const bindings = new Map(Object.entries(plan.bindings));
  for (const [instance, seat] of bindings) {
    text(instance, '实例');
    roleOf(text(seat, '席位'));
    check((instance === plan.teamRoot) === (seat === 'lead'), '根实例与 lead 席位必须一致');
  }
  check(Array.isArray(plan.tasks) && plan.tasks.length, '缺少任务');
  const tasks = new Map();
  const files = new Map();
  const writers = new Set();
  for (const task of plan.tasks) {
    const seat = bindings.get(task?.assignee);
    check(seat, '任务承接者未绑定');
    const role = roleOf(seat);
    const extra = role === 'splitter' ? ['directory', 'createdRound'] : ['splitTaskId', 'splitRound'];
    if (role === 'tester') extra.push('testScope');
    fields(task, common.concat(extra), 'T1');
    for (const key of ['id', 'section', 'goal', 'stop', 'evidence']) text(task[key], 'T1.' + key);
    check(!tasks.has(task.id), '任务编号重复 ' + task.id);
    if (role === 'writer') {
      check(!writers.has(task.assignee), '不同 slice 须使用独立 writer 实例：' + task.assignee);
      writers.add(task.assignee);
    }
    positive(task.round, task.id + '.round');
    positive(task.budgetSteps, task.id + '.budgetSteps');
    strings(task.acceptance, task.id + '.acceptance');
    strings(task.dependsOn, task.id + '.dependsOn', true);
    const writes = writeFiles(task, role);
    for (const path of writes) {
      const key = path.toLowerCase();
      if (files.has(key)) throw new Error('写域冲突 ' + path + '：' + files.get(key) + ' / ' + task.id);
      files.set(key, task.id);
    }
    tasks.set(task.id, {
      id: task.id, seat, role, assignee: task.assignee, round: task.round,
      scope: reviewScope(task, seat, role), key: creationKey(plan, task, role),
      dependsOn: task.dependsOn, writes,
    });
  }
  for (const path of files.keys()) {
    let parent = path;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      check(!files.has(parent), '同一路径同时用作文件和目录：' + parent);
    }
  }
  const ordered = orderTasks(tasks, new Set(approved));
  const warnings = reviewPlan(plan, tasks, bindings);
  return { teamRoot: plan.teamRoot, batchId: plan.batchId, tasks: ordered, warnings };
}

if (import.meta.main) {
  try {
    check(process.argv.length === 3, '用法：node m2/validate.mjs <批次.json>');
    const plan = JSON.parse(readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/u, ''));
    console.log(JSON.stringify({ valid: true, ...validate(plan) }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ valid: false, error: error.message }));
    process.exitCode = 1;
  }
}
