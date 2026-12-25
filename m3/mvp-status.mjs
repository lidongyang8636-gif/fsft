import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import splitExample from '../m2/examples/split.json' with { type: 'json' };

export const paths = {
  draft: 'slices/split-status/drafts/1/frontier.md',
  handoff: 'slices/split-status/HANDOFF.1.md',
  manifest: 'slices/split-status/frozen.1.json',
  product: 'web/status.html',
  tests: 'tests/status-assertions.json',
  results: 'tests/status-result.json',
};
export const digest = value => createHash('sha256').update(value).digest('hex');
export const json = value => JSON.stringify(value, null, 2) + '\n';

export function splitPlan(teamRoot) {
  const plan = structuredClone(splitExample);
  plan.teamRoot = teamRoot;
  const task = plan.tasks[0];
  task.goal = '切分状态页及其独立验证';
  task.writes.draft = ['drafts/1/frontier.md'];
  task.acceptance = ['前端和测试分别有席位、写域及验收方法'];
  return plan;
}

export function statusPlan(teamRoot, splitTaskId) {
  const draft = (id, assignee, goal, writes, evidence) => ({
    id, assignee, splitTaskId, splitRound: 1, round: 1, section: '§5 · 未知状态显示警告',
    goal, writes, evidence, dependsOn: [], budgetSteps: 12, stop: '冻结依据或签核记录不一致时暂停',
    acceptance: ['正常和未知状态均符合冻结行为'],
  });
  return {
    version: 1, teamRoot, batchId: splitExample.batchId, contract: splitExample.contract,
    difficulty: 'low', bindings: { app: 'writer-frontier', verification: 'tester', review: 'writer-frontier/reviewer' },
    tasks: [
      draft('C', 'app', '实现状态页', { product: [paths.product] }, paths.results),
      { ...draft('T', 'verification', '编写并执行状态验证', { test: [paths.tests], evidence: [paths.results] },
        paths.results), testScope: 'writer-frontier' },
    ],
    checkpoints: [{ tasks: ['C', 'T'], when: '冻结与验收', evidence: paths.results,
      signer: 'review', pass: '签核后的断言在当前产物快照上通过' }],
  };
}

export function frozenDraft(draft) {
  return '# Frontier 单端状态页\n\n\x60\x60\x60json\n' + json(draft) + '\x60\x60\x60\n';
}

// The first snapshot models a regression. Only these fixed fixture programs
// may run in this smoke, even if a write tool supplies different HTML.
export function page(fixed) {
  const fallback = fixed ? '警告' : '正常';
  return '<!doctype html>\n<html lang="zh-CN"><meta charset="utf-8"><title>状态</title>\n'
    + '<output id="status" aria-live="polite"></output>\n<script>\n'
    + 'const input = new URLSearchParams(location.search).get("status");\n'
    + 'document.getElementById("status").textContent = input === "ok" ? "正常" : "' + fallback + '";\n'
    + '</script>\n</html>\n';
}

export function runStatusCases(html, tests) {
  assert.ok(html === page(false) || html === page(true), '验收仅执行固定的状态页样例');
  const script = html.split('<script>\n')[1].split('</script>')[0];
  return tests.map(({ input, expected }) => {
    const output = { textContent: '' };
    runInNewContext(script, {
      URLSearchParams, location: { search: '?' + new URLSearchParams({ status: input }) },
      document: { getElementById: id => { assert.equal(id, 'status'); return output; } },
    }, { timeout: 100 });
    return { input, expected, actual: output.textContent, pass: output.textContent === expected };
  });
}
