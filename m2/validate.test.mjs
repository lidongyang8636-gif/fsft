import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validate } from './validate.mjs';
import registry from './roles.json' with { type: 'json' };
import split from './examples/split.json' with { type: 'json' };
import status from './examples/status.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const run = (plan, approved) => validate(plan, root, approved);

test('注册表逐席位对应 M1 组织树，三个 writer 各有独立只读子席位', () => {
  const document = readFileSync(new URL('../' + split.contract.file, import.meta.url), 'utf8');
  const tree = document.split(String.fromCharCode(96).repeat(3))[1].trim().split(/\r?\n/u).slice(1);
  let parent;
  const paths = tree.map(line => {
    const name = line.split(' ').at(-1);
    if (line.startsWith('│')) return parent + '/' + name;
    parent = name;
    return name;
  });
  assert.deepEqual(Object.keys(registry.seats).sort(), paths.sort());
  assert.equal(Object.keys(registry.roles).length, 9);
  for (const seat of paths) {
    const role = registry.seats[seat];
    const expected = seat.includes('/') ? seat.split('/')[1] : seat;
    assert.equal(role, expected.startsWith('writer-') ? 'writer' : expected);
    assert.ok(registry.roles[role]);
    if (seat.includes('/') || seat === 'reviewer-lead') assert.deepEqual(registry.roles[role].writes, []);
  }
});

test('切分 T1 展开六个文件，返修推进执行轮次并复用建单键', () => {
  const [initial] = run(split).tasks;
  assert.equal(initial.writes.length, 6);
  assert.ok(initial.writes.every(path => path.startsWith('slices/split-status/')));
  const next = structuredClone(split);
  next.tasks[0].round = 2;
  next.tasks[0].writes = { draft: ['drafts/2/S.md'], handoff: ['HANDOFF.2.md'], manifest: ['frozen.2.json'] };
  assert.deepEqual(run(next).tasks[0].key, initial.key);
});

test('全栈任务乱序输入仍满足 S → B 与 A、B、C → D，保留各自切分轮次', () => {
  const plan = structuredClone(status);
  plan.tasks.reverse();
  const result = run(plan);
  const ids = result.tasks.map(task => task.id);
  assert.ok(ids.indexOf('S') < ids.indexOf('B'));
  assert.equal(ids.at(-1), 'D');
  assert.deepEqual(result.tasks.at(-1).key, ['draft', '42', 2, 'D', plan.contract.sha256]);
  assert.deepEqual(result.warnings, []);
});

test('分批批准时后一批草案可引用早先批次已批准的前置任务', () => {
  const plan = structuredClone(status);
  const keep = ['S', 'B', 'D'];
  plan.tasks = plan.tasks.filter(task => keep.includes(task.id));
  plan.checkpoints = plan.checkpoints.filter(point => point.tasks.every(id => keep.includes(id)));
  plan.difficulty = 'low';
  assert.throws(() => run(plan), /缺少前置任务 A/);
  assert.deepEqual(run(plan, ['A', 'B', 'C']).tasks.map(task => task.id), ['S', 'B', 'D']);
  assert.throws(() => run(plan, ['A', 'B']), /缺少前置任务 C/);
});

test('单端难度建议仅提示，检查点仍须覆盖执行单', () => {
  const plan = structuredClone(status);
  plan.tasks = plan.tasks.filter(task => task.id === 'C');
  plan.checkpoints = plan.checkpoints.filter(point => point.signer === 'app-check');
  plan.reviewRounds = [];
  plan.difficulty = 'high';
  assert.equal(run(plan).warnings.length, 1);
  plan.difficulty = 'low';
  assert.deepEqual(run(plan).warnings, []);
  plan.checkpoints = [];
  assert.throws(() => run(plan), /缺少检查点/);
});

for (const path of ['../A.md', 'drafts/1/../../A.md', 'drafts/1/*', 'drafts/1/..\\A.md',
  'drafts/1/C:/A.md', 'drafts/1/NUL.md', 'drafts/0/A.md', '/absolute.md']) {
  test('拒绝切分草案路径 ' + path, () => {
    const plan = structuredClone(split);
    plan.tasks[0].writes.draft = [path];
    assert.throws(() => run(plan), /非法相对路径|本轮 drafts/);
  });
}

test('端内样本由本端签核，跨端样本由全局签核', () => {
  const plan = structuredClone(status);
  const point = plan.checkpoints.find(item => item.tasks.includes('S'));
  point.signer = 'server-check';
  assert.throws(() => run(plan), /签核者/);
  plan.tasks.find(task => task.id === 'S').testScope = 'writer-backend';
  assert.doesNotThrow(() => run(plan));
  point.signer = 'integration-check';
  assert.throws(() => run(plan), /端内测试资产/);
});

test('CLI 输出 JSON；无效输入返回非零且不输出部分方案', () => {
  const cli = file => spawnSync(process.execPath, ['m2/validate.mjs', file], { cwd: root, encoding: 'utf8' });
  const ok = cli('m2/examples/status.json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).tasks.map(task => task.id), ['A', 'C', 'S', 'B', 'D']);
  const invalid = cli('m2/roles.json');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(JSON.parse(invalid.stderr).valid, false);
});

const invalid = [
  ['冻结契约漂移', p => { p.contract.sha256 = '0'.repeat(64); }, /契约内容已变化/],
  ['未来席位', p => { p.bindings.app = 'writer-movie'; }, /未注册席位/],
  ['子审查者写入', p => { p.tasks[1].assignee = 'app-check'; }, /reviewer.writes/],
  ['Tester 写产品', p => { p.tasks[2].writes.product = ['web/product.js']; }, /tester.writes/],
  ['执行者自签', p => { p.checkpoints.at(-1).signer = 'verification'; }, /签核者/],
  ['跨端借签', p => { p.checkpoints[2].signer = 'server-check'; }, /签核者/],
  ['遗漏三轮审查', p => { p.reviewRounds.pop(); }, /三轮/],
  ['重复引用同一实例', p => { p.tasks[1].assignee = 'server'; }, /独立 writer/],
  ['写域大小写冲突', p => { p.tasks[3].writes.test = ['TESTS/Status.json']; }, /写域冲突/],
  ['文件与目录冲突', p => { p.tasks[3].writes.test = ['tests']; }, /文件和目录/],
  ['缺失前置单', p => { p.tasks[0].dependsOn = ['X']; }, /缺少前置任务/],
  ['循环依赖', p => { p.tasks[0].dependsOn = ['D']; }, /循环依赖/],
  ['未知字段', p => { p.tasks[0].writeScope = ['other']; }, /未知字段/],
  ['空退出判据', p => { p.tasks[0].acceptance = []; }, /缺少列表项/],
  ['重复任务 ID', p => { p.tasks[1].id = 'A'; }, /任务编号重复/],
];
for (const [name, change, reason] of invalid) {
  test('拒绝' + name, () => {
    const plan = structuredClone(status);
    change(plan);
    assert.throws(() => run(plan), reason);
  });
}
