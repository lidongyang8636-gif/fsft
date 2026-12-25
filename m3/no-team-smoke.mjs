import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localModel, runSdk } from '../m2/local-sdk.mjs';

assert.ok(process.argv[2], '用法: node m3/no-team-smoke.mjs <dsh/lib/bin.js> [evidence.json]');
const cli = resolve(process.argv[2]);
const evidencePath = process.argv[3] === undefined ? undefined : resolve(process.argv[3]);
const dshPackage = JSON.parse(readFileSync(resolve(cli, '../../package.json'), 'utf8'));
assert.equal(dshPackage.name, '@deepseek-ai/dsh');
assert.equal(dshPackage.version, '0.3.0-rc.3');

const guardPlugin = fileURLToPath(new URL('./guard-plugin.mjs', import.meta.url));
const presetToolsPlugin = fileURLToPath(new URL('./preset-tools.mjs', import.meta.url));

const action = (name, input, options = {}) => ({ name, input, ...options });
const expected = (name, input, pattern) => action(name, input, { expectedError: pattern });
const send = (agent, message) => action('send_message', { agent, message });
const get = taskId => action('team_task_get', { task_id: taskId });
const update = (task, actionName, extra = {}) => action('team_task_update', {
  task_id: task.id, expected_revision: task.revision, action: actionName, ...extra,
});

function* waitForMarkers(markers) {
  let input;
  for (let attempt = 0; attempt < 6; attempt++) {
    input = yield action('wait_agent', { timeout_ms: 10000 });
    if (markers.every(marker => input.text.includes(marker))) return input;
  }
  assert.fail('未收齐消息 ' + markers.join(', ') + '；末尾：' + input.text.slice(-400));
}

function readAudit(auditPath) {
  if (!existsSync(auditPath)) return [];
  const raw = readFileSync(auditPath, 'utf8').trim();
  if (!raw) return [];
  return raw.split(/\r?\n/u).map(line => JSON.parse(line));
}

function makeTempEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), 'fsft-m3-noteam-' + tag + '-'));
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(join(workspaceRoot, 'web'), { recursive: true });
  return {
    root,
    workspaceRoot,
    policyPath: join(root, 'policy.json'),
    auditPath: join(root, 'audit.jsonl'),
    patchPath: join(root, 'team.json'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function saveAtomic(path, data) {
  const temporary = path + '.tmp';
  writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n');
  renameSync(temporary, path);
}

function createDriver({ start, onControl }) {
  const threads = new Map();
  const rejections = [];
  const results = [];
  let leadResult;
  function reply(body, index) {
    const blocks = body.messages.flatMap(message => message.content);
    const text = blocks.map(block => block.text ?? '').join('\n');
    const name = text.match(/Your name is "([^"]+)"/)?.[1];
    assert.ok(name, '模型请求缺少成员身份');
    if (!threads.has(name)) {
      threads.set(name, { steps: start(name, text, body), pending: null });
    }
    const thread = threads.get(name);
    const input = { text, body };
    if (thread.pending !== null) {
      const block = blocks.findLast(item => item.tool_use_id === thread.pending.id);
      assert.ok(block, '缺少工具结果 ' + thread.pending.name);
      const raw = block.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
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
      const outcome = onControl(step.value);
      step = thread.steps.next(outcome);
    }
    if (step.done) {
      thread.pending = null;
      if (name === 'lead' && step.value !== undefined) leadResult = step.value;
      return { type: 'text', text: 'OK' };
    }
    thread.pending = { type: 'tool_use', id: 'call-' + index, ...step.value };
    return { type: 'tool_use', id: thread.pending.id, name: thread.pending.name, input: thread.pending.input };
  }
  return { reply, rejections, results, get leadResult() { return leadResult; } };
}

function assertCompleted(events) {
  const turns = events.filter(item => item.event.type === 'turn/end');
  assert.ok(turns.length > 0);
  for (const { event } of turns) {
    assert.equal(event.data.reason.kind, 'completed', JSON.stringify(event.data.reason));
  }
}

async function runScenarioA() {
  const env = makeTempEnv('a');
  const sessionId = 'fsft-noteam-a';
  try {
    saveAtomic(env.policyPath, {
      version: 1,
      mode: 'team',
      teamRoot: sessionId,
      dispatches: [],
      appointments: [{
        id: 'lead', instanceId: sessionId, runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
      }],
    });
    writeFileSync(env.patchPath, JSON.stringify([
      { id: 'agent-team', config: { defaultEnabled: false } },
      { id: 'session-log-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { insert: [{
        id: 'fsft-m3-guard', name: guardPlugin,
        config: { workspaceRoot: env.workspaceRoot, policyPath: env.policyPath, auditPath: env.auditPath },
      }] },
    ]));
    const driver = createDriver({
      start: () => (function* () {
        yield expected('write', { file_path: 'web/blocked.txt', content: 'nope\n' },
          /^Error: \[FSFT_TEAM_DISABLED\]/u);
        yield expected('pwsh', { command: 'Write-Output hi', description: 'try shell while team off' },
          /^Error: \[FSFT_TEAM_DISABLED\]/u);
        return { checked: true };
      })(),
      onControl: () => { throw new Error('unexpected control'); },
    });
    const model = await localModel(driver.reply, { maxRequests: 20 });
    let events;
    try {
      events = await runSdk({
        cli, root: env.root, model, sessionId, patch: env.patchPath,
        prompt: 'Scenario A: team mode with Agent Team disabled',
      });
      model.check();
    } finally {
      model.close();
    }
    assertCompleted(events);
    assert.equal(existsSync(join(env.workspaceRoot, 'web', 'blocked.txt')), false);
    const audit = readAudit(env.auditPath);
    assert.equal(audit.length, 2);
    for (const entry of audit) {
      assert.equal(entry.decision, 'deny');
      assert.equal(entry.code, 'FSFT_TEAM_DISABLED');
      assert.equal(entry.mode, 'team');
      assert.equal(entry.teamEnabled, false);
    }
    return { status: 'PASS', requests: model.requests, rejections: driver.rejections, audit };
  } finally {
    env.cleanup();
  }
}

async function runScenarioB() {
  const env = makeTempEnv('b');
  const sessionId = 'fsft-noteam-b';
  try {
    const togglePath = join(env.root, 'toggle-team.mjs');
    writeFileSync(togglePath, [
      "export const name = 'fsft-test-toggle-team';",
      "export const inject = ['agentTeams', 'tools'];",
      'export function apply(ctx) {',
      "  ctx.on('tools/post-execute', async (exec, _result, next) => {",
      "    if (exec.name === 'read' && exec.arguments?.file_path === 'trigger-disable-team.txt' && exec.agent) {",
      '      await ctx.agentTeams.setEnabled(exec.agent, false);',
      '    }',
      '    return next();',
      '  });',
      '}',
      '',
    ].join('\n'));
    writeFileSync(join(env.workspaceRoot, 'trigger-disable-team.txt'), 'disable\n');
    const policy = {
      version: 1,
      mode: 'team',
      appointments: [{
        id: 'lead', instanceId: sessionId, runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
      }],
    };
    saveAtomic(env.policyPath, policy);
    writeFileSync(env.patchPath, JSON.stringify([
      { id: 'agent-team', config: { defaultEnabled: true } },
      { id: 'subagent', config: { maxDepth: 2 } },
      { id: 'session-log-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { insert: [
        { id: 'fsft-m3-guard', name: guardPlugin,
          config: { workspaceRoot: env.workspaceRoot, policyPath: env.policyPath, auditPath: env.auditPath } },
        { id: 'fsft-test-toggle-team', name: togglePath },
      ] },
    ]));
    const ids = new Map([['lead', sessionId]]);
    const driver = createDriver({
      start: (name, text) => {
        if (name === 'lead') {
          return (function* () {
            const task = (yield action('team_task_create', {
              subject: 'FSFT toggle', description: '["toggle"]', write_scopes: ['web/status.html'], blocked_by: [],
            })).value;
            yield action('subagent', {
              name: 'writer-frontier', description: 'writer',
              prompt: 'TASK=' + task.id + '\nWait for GO.',
            });
            yield { control: 'appoint', runtimeName: 'writer-frontier', seat: 'writer-frontier', taskId: task.id };
            yield send('writer-frontier', 'GO:before');
            yield* waitForMarkers(['BEFORE:ok']);
            yield action('read', { file_path: 'trigger-disable-team.txt' }, { record: 'lead:disable-team' });
            yield send('writer-frontier', 'GO:after');
            yield* waitForMarkers(['AFTER:denied']);
            yield expected('write', { file_path: 'web/lead-after.txt', content: 'bypass\n' },
              /^Error: \[FSFT_TEAM_DISABLED\]/u);
            return { taskId: task.id };
          })();
        }
        const taskId = text.match(/\bTASK=(task-\d+)\b/)?.[1];
        assert.ok(taskId, 'writer 缺少 TASK id');
        return (function* () {
          yield* waitForMarkers(['GO:before']);
          const initial = (yield get(taskId)).value;
          yield update(initial, 'claim');
          yield action('write', { file_path: 'web/status.html', content: 'before-off\n' },
            { record: 'writer:before-off' });
          yield send('lead', 'BEFORE:ok');
          yield* waitForMarkers(['GO:after']);
          yield expected('write', { file_path: 'web/status.html', content: 'after-off\n' },
            /^Error: \[FSFT_TEAM_DISABLED\]/u);
          yield send('lead', 'AFTER:denied');
        })();
      },
      onControl: cmd => {
        const instanceId = ids.get(cmd.runtimeName);
        assert.ok(instanceId, '未发现实例 ' + cmd.runtimeName);
        policy.appointments.push({
          id: 'apt-2', instanceId, runtimeName: cmd.runtimeName, seat: cmd.seat,
          taskId: cmd.taskId, status: 'active', shell: false,
        });
        saveAtomic(env.policyPath, policy);
        return { applied: true };
      },
    });
    const model = await localModel(driver.reply, { maxRequests: 60 });
    let events;
    try {
      events = await runSdk({
        cli, root: env.root, model, sessionId, patch: env.patchPath,
        prompt: 'Scenario B: mid-session disable Agent Team',
        onEvent: ({ event }) => {
          if (event.type === 'subagent/catalog' && typeof event.data?.name === 'string' && typeof event.data?.childId === 'string') {
            ids.set(event.data.name, event.data.childId);
          }
        },
      });
      model.check();
    } finally {
      model.close();
    }
    assertCompleted(events);
    assert.equal(readFileSync(join(env.workspaceRoot, 'web', 'status.html'), 'utf8'), 'before-off\n');
    assert.equal(existsSync(join(env.workspaceRoot, 'web', 'lead-after.txt')), false);
    const audit = readAudit(env.auditPath);
    assert.ok(audit.some(e => e.decision === 'allow' && e.tool === 'write' && e.teamEnabled === true && e.mode === 'team'));
    const disabledDenies = audit.filter(e => e.decision === 'deny' && e.code === 'FSFT_TEAM_DISABLED');
    assert.equal(disabledDenies.length, 2);
    assert.ok(disabledDenies.some(e => e.runtimeName === 'writer-frontier' && e.teamEnabled === false));
    assert.ok(disabledDenies.some(e => e.runtimeName === 'lead' && e.teamEnabled === false));
    return { status: 'PASS', requests: model.requests, rejections: driver.rejections, audit };
  } finally {
    env.cleanup();
  }
}

async function runScenarioC() {
  const env = makeTempEnv('c');
  const sessionId = 'fsft-noteam-c';
  const profileName = 'fsft-m3-noteam';
  try {
    const childEnv = {
      DSH_HOME: join(env.root, 'home'), DSH_TELEMETRY_DISABLED: '1',
      HOME: env.root, USERPROFILE: env.root, NO_PROXY: '127.0.0.1,localhost',
    };
    for (const [key, value] of Object.entries(process.env)) {
      if (['path', 'systemroot', 'comspec', 'pathext', 'temp', 'tmp', 'lang'].includes(key.toLowerCase())) childEnv[key] = value;
    }
    const init = spawnSync(process.execPath, [
      cli, '--profile', profileName, '--from-default-profile', 'sdk-preset', '--help',
    ], { cwd: env.workspaceRoot, env: childEnv, windowsHide: true, timeout: 120000, encoding: 'utf8' });
    assert.equal(init.status, 0, '初始化 sdk-preset profile 失败：' + init.stderr);

    const policy = {
      version: 1,
      mode: 'single',
      teamRoot: sessionId,
      appointments: [{
        id: 'lead', instanceId: sessionId, runtimeName: 'lead', seat: 'lead',
        taskId: null, status: 'active', writeScopes: ['web/single.html'], shell: false,
      }],
    };
    saveAtomic(env.policyPath, policy);

    const control = { id: 'coordination', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } };
    const spawnReviewer = {
      id: 'spawn-reviewer', name: '@deepseek-ai/dsh-tool-subagent',
      config: { toolName: 'spawn_reviewer', provider: 'spawn', agentPreset: 'fsft-reviewer' },
    };
    const fsWritable = { id: 'files', name: '@deepseek-ai/dsh-tool-fs' };
    const fsReadOnly = { id: 'files', name: '@deepseek-ai/dsh-tool-fs', config: { write: false, edit: false, applyPatch: false, readImage: false } };
    const shell = { id: 'shell', name: '@deepseek-ai/dsh-tool-pwsh' };
    const readOnlyPresets = ['fsft-reviewer'];
    const preset = (id, plugins) => ({ id: 'preset-' + id, name: '@deepseek-ai/dsh-agent-preset', config: { id, plugins } });

    writeFileSync(env.patchPath, JSON.stringify([
      { id: 'agent-preset-registry', config: { default: 'fsft-lead' } },
      { id: 'agent-team', config: { defaultEnabled: false } },
      { id: 'subagent', config: { maxDepth: 2 } },
      { id: 'session-log-deepseek', disabled: true },
      { id: 'plugin-package-inventory-deepseek', disabled: true },
      { insert: [
        { id: 'fsft-m3-guard', name: guardPlugin,
          config: { workspaceRoot: env.workspaceRoot, policyPath: env.policyPath, auditPath: env.auditPath } },
        { id: 'fsft-preset-tools', name: presetToolsPlugin, config: { readOnlyPresets } },
        preset('fsft-lead', [control, fsWritable, shell, spawnReviewer]),
        preset('fsft-reviewer', [control, fsReadOnly]),
      ] },
    ]));

    const ids = new Map([['lead', sessionId]]);
    let reviewerSchemas = [];
    const driver = createDriver({
      start: (name, _text, body) => {
        if (name === 'lead') {
          return (function* () {
            yield action('write', { file_path: 'web/single.html', content: 'single-ok\n' }, { record: 'lead:write-single' });
            yield expected('write', { file_path: 'web/outside.html', content: 'nope\n' },
              /^Error: \[FSFT_WRITE_OUT_OF_SCOPE\]/u);
            yield expected('pwsh', { command: 'Write-Output hi', description: 'try shell in single mode' },
              /^Error: \[FSFT_SHELL_NOT_AUTHORIZED\]/u);
            yield action('spawn_reviewer', {
              name: 'reviewer-lead', description: 'single-mode read-only reviewer',
              prompt: 'Wait for GO.',
            });
            yield { control: 'appoint', runtimeName: 'reviewer-lead', seat: 'reviewer-lead' };
            yield send('reviewer-lead', 'GO:check');
            yield* waitForMarkers(['REV:done']);
            return { single: true };
          })();
        }
        reviewerSchemas = body.tools.map(t => t.name).sort();
        return (function* () {
          yield* waitForMarkers(['GO:check']);
          const readRes = yield action('read', { file_path: 'web/single.html' }, { record: 'reviewer:read-single' });
          assert.ok(readRes.raw.includes('single-ok'), '只读 reviewer 未读到 single-ok：' + readRes.raw);
          yield send('lead', 'REV:done');
        })();
      },
      onControl: cmd => {
        const instanceId = ids.get(cmd.runtimeName);
        assert.ok(instanceId, '未发现实例 ' + cmd.runtimeName);
        policy.appointments.push({
          id: 'apt-rev', instanceId, runtimeName: cmd.runtimeName, seat: cmd.seat,
          taskId: null, status: 'active', writeScopes: [], shell: false,
        });
        saveAtomic(env.policyPath, policy);
        return { applied: true };
      },
    });
    const model = await localModel(driver.reply, { maxRequests: 40 });
    let events;
    try {
      events = await runSdk({
        cli, root: env.root, model, sessionId, profile: profileName, patch: env.patchPath,
        prompt: 'Scenario C: single mode without Agent Team + preset-tools',
        onEvent: ({ event }) => {
          if (event.type === 'subagent/catalog' && typeof event.data?.name === 'string' && typeof event.data?.childId === 'string') {
            ids.set(event.data.name, event.data.childId);
          }
        },
      });
      model.check();
    } finally {
      model.close();
    }
    assertCompleted(events);
    assert.equal(readFileSync(join(env.workspaceRoot, 'web', 'single.html'), 'utf8'), 'single-ok\n');
    assert.equal(existsSync(join(env.workspaceRoot, 'web', 'outside.html')), false);
    const audit = readAudit(env.auditPath);
    assert.ok(audit.some(e => e.decision === 'allow' && e.mode === 'single' && e.teamEnabled === false && e.tool === 'write'));
    assert.ok(audit.some(e => e.decision === 'deny' && e.code === 'FSFT_WRITE_OUT_OF_SCOPE' && e.mode === 'single'));
    assert.ok(audit.some(e => e.decision === 'deny' && e.code === 'FSFT_SHELL_NOT_AUTHORIZED' && e.mode === 'single'));
    // Second sub-check: ordinary subagent WITHOUT preset-tools (so write tool is visible) hits FSFT_READ_ONLY in single mode.
    const envRo = makeTempEnv('c-ro');
    const sessionRo = 'fsft-noteam-c-ro';
    try {
      const policyRo = {
        version: 1, mode: 'single', teamRoot: sessionRo,
        appointments: [{
          id: 'lead', instanceId: sessionRo, runtimeName: 'lead', seat: 'lead',
          taskId: null, status: 'active', writeScopes: ['web/single.html'], shell: false,
        }],
      };
      saveAtomic(envRo.policyPath, policyRo);
      writeFileSync(join(envRo.workspaceRoot, 'web', 'single.html'), 'single-ro-check\n');
      writeFileSync(envRo.patchPath, JSON.stringify([
        { id: 'agent-team', config: { defaultEnabled: false } },
        { id: 'subagent', config: { maxDepth: 2 } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'plugin-package-inventory-deepseek', disabled: true },
        { insert: [{
          id: 'fsft-m3-guard', name: guardPlugin,
          config: { workspaceRoot: envRo.workspaceRoot, policyPath: envRo.policyPath, auditPath: envRo.auditPath },
        }] },
      ]));
      const idsRo = new Map([['lead', sessionRo]]);
      const driverRo = createDriver({
        start: name => name === 'lead'
          ? (function* () {
            yield action('subagent', { name: 'reviewer-lead', description: 'ro', prompt: 'Wait for GO.' });
            yield { control: 'appoint', runtimeName: 'reviewer-lead', seat: 'reviewer-lead' };
            yield send('reviewer-lead', 'GO:ro');
            yield* waitForMarkers(['RO:done']);
          })()
          : (function* () {
            yield* waitForMarkers(['GO:ro']);
            yield action('read', { file_path: 'web/single.html' }, { record: 'reviewer-ro:read' });
            yield expected('write', { file_path: 'web/single.html', content: 'hack\n' }, /^Error: \[FSFT_READ_ONLY\]/u);
            yield send('lead', 'RO:done');
          })(),
        onControl: cmd => {
          policyRo.appointments.push({
            id: 'apt-rev-ro', instanceId: idsRo.get(cmd.runtimeName), runtimeName: cmd.runtimeName,
            seat: cmd.seat, taskId: null, status: 'active', writeScopes: ['web/single.html'], shell: false,
          });
          saveAtomic(envRo.policyPath, policyRo);
          return { applied: true };
        },
      });
      const modelRo = await localModel(driverRo.reply, { maxRequests: 30 });
      let eventsRo;
      try {
        eventsRo = await runSdk({
          cli, root: envRo.root, model: modelRo, sessionId: sessionRo, patch: envRo.patchPath,
          prompt: 'Scenario C sub-check: single mode read-only subagent write denied',
          onEvent: ({ event }) => {
            if (event.type === 'subagent/catalog' && typeof event.data?.name === 'string' && typeof event.data?.childId === 'string') {
              idsRo.set(event.data.name, event.data.childId);
            }
          },
        });
        modelRo.check();
      } finally {
        modelRo.close();
      }
      assertCompleted(eventsRo);
      assert.equal(readFileSync(join(envRo.workspaceRoot, 'web', 'single.html'), 'utf8'), 'single-ro-check\n');
      const auditRo = readAudit(envRo.auditPath);
      assert.ok(auditRo.some(e => e.decision === 'deny' && e.code === 'FSFT_READ_ONLY' && e.mode === 'single' && e.teamEnabled === false));
      return {
        status: 'PASS',
        presetCheck: { requests: model.requests, reviewerSchemas, rejections: driver.rejections, audit },
        readOnlyGuardCheck: { requests: modelRo.requests, rejections: driverRo.rejections, audit: auditRo },
      };
    } finally {
      envRo.cleanup();
    }
  } finally {
    env.cleanup();
  }
}

async function runScenarioD() {
  async function subRun(label, { unmatchedRoot, policyContent, expectAllow }) {
    const env = makeTempEnv('d-' + label);
    const sessionId = 'fsft-noteam-d-' + label;
    try {
      writeFileSync(env.policyPath, typeof policyContent === 'string' ? policyContent : JSON.stringify(policyContent, null, 2) + '\n');
      const guardConfig = { workspaceRoot: env.workspaceRoot, policyPath: env.policyPath, auditPath: env.auditPath };
      if (unmatchedRoot !== undefined) guardConfig.unmatchedRoot = unmatchedRoot;
      writeFileSync(env.patchPath, JSON.stringify([
        { id: 'agent-team', config: { defaultEnabled: false } },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'plugin-package-inventory-deepseek', disabled: true },
        { insert: [{ id: 'fsft-m3-guard', name: guardPlugin, config: guardConfig }] },
      ]));
      const driver = createDriver({
        start: () => (function* () {
          if (expectAllow) {
            yield action('write', { file_path: 'web/unrelated.txt', content: 'passthrough-ok\n' }, { record: 'd:write' });
          } else {
            const expectedCode = label === 'corrupt' ? /^Error: \[FSFT_POLICY_UNAVAILABLE\]/u : /^Error: \[FSFT_TEAM_MISMATCH\]/u;
            yield expected('write', { file_path: 'web/unrelated.txt', content: 'blocked\n' }, expectedCode);
          }
        })(),
        onControl: () => { throw new Error('unexpected control'); },
      });
      const model = await localModel(driver.reply, { maxRequests: 15 });
      let events;
      try {
        events = await runSdk({
          cli, root: env.root, model, sessionId, patch: env.patchPath,
          prompt: 'Scenario D (' + label + ')',
        });
        model.check();
      } finally {
        model.close();
      }
      assertCompleted(events);
      const audit = readAudit(env.auditPath);
      if (expectAllow) {
        assert.equal(readFileSync(join(env.workspaceRoot, 'web', 'unrelated.txt'), 'utf8'), 'passthrough-ok\n');
        assert.equal(audit.length, 1);
        assert.equal(audit[0].decision, 'passthrough');
        assert.equal(audit[0].reason, 'unmatched-root');
      } else {
        assert.equal(existsSync(join(env.workspaceRoot, 'web', 'unrelated.txt')), false);
        assert.equal(audit.length, 1);
        assert.equal(audit[0].decision, 'deny');
        assert.equal(audit[0].code, label === 'corrupt' ? 'FSFT_POLICY_UNAVAILABLE' : 'FSFT_TEAM_MISMATCH');
        if (label === 'corrupt') {
          assert.equal(audit[0].mode, null);
        }
      }
      return { status: 'PASS', requests: model.requests, rejections: driver.rejections, audit };
    } finally {
      env.cleanup();
    }
  }

  const otherPolicy = {
    version: 1, mode: 'team', teamRoot: 'other-session-id', dispatches: [],
    appointments: [{
      id: 'lead', instanceId: 'other-session-id', runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
    }],
  };
  const denyDefault = await subRun('deny', { policyContent: otherPolicy, expectAllow: false });
  const passthrough = await subRun('passthrough', { unmatchedRoot: 'passthrough', policyContent: otherPolicy, expectAllow: true });
  const corrupt = await subRun('corrupt', { unmatchedRoot: 'passthrough', policyContent: '{not-valid-json', expectAllow: false });
  return { denyDefault, passthrough, corrupt };
}

async function runScenarioE() {
  async function subRun(label, { policy, steps, check }) {
    const env = makeTempEnv('e-' + label);
    const sessionId = 'fsft-noteam-e-' + label;
    try {
      const boundPolicy = {
        ...policy,
        teamRoot: sessionId,
        appointments: policy.appointments.map(item => (
          item.instanceId === '__SESSION__' ? { ...item, instanceId: sessionId } : item
        )),
      };
      saveAtomic(env.policyPath, boundPolicy);
      writeFileSync(env.patchPath, JSON.stringify([
        { id: 'agent-team', disabled: true },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'plugin-package-inventory-deepseek', disabled: true },
        { insert: [{
          id: 'fsft-m3-guard', name: guardPlugin,
          config: { workspaceRoot: env.workspaceRoot, policyPath: env.policyPath, auditPath: env.auditPath },
        }] },
      ]));
      let toolNames = [];
      const driver = createDriver({
        start: (_name, _text, body) => {
          toolNames = body.tools.map(t => t.name).sort();
          assert.ok(toolNames.every(name => !name.startsWith('team_task_')),
            'agent-team 禁用时不应出现 team_task_* 工具：' + toolNames.join(', '));
          return steps();
        },
        onControl: () => { throw new Error('unexpected control'); },
      });
      const model = await localModel(driver.reply, { maxRequests: 20 });
      let events;
      try {
        events = await runSdk({
          cli, root: env.root, model, sessionId, patch: env.patchPath,
          prompt: 'Scenario E (' + label + '): agent-team plugin completely disabled',
        });
        model.check();
      } finally {
        model.close();
      }
      assertCompleted(events);
      const audit = readAudit(env.auditPath);
      check({ env, audit, toolNames });
      return { status: 'PASS', requests: model.requests, toolNames, rejections: driver.rejections, audit };
    } finally {
      env.cleanup();
    }
  }

  const teamMode = await subRun('team', {
    policy: {
      version: 1, mode: 'team', dispatches: [],
      appointments: [{
        id: 'lead', instanceId: '__SESSION__', runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
      }],
    },
    steps: () => (function* () {
      yield expected('write', { file_path: 'web/blocked-absent.txt', content: 'nope\n' },
        /^Error: \[FSFT_TEAM_DISABLED\]/u);
      yield expected('pwsh', { command: 'Write-Output hi', description: 'try shell with agent-team disabled' },
        /^Error: \[FSFT_TEAM_DISABLED\]/u);
    })(),
    check: ({ env, audit }) => {
      assert.equal(existsSync(join(env.workspaceRoot, 'web', 'blocked-absent.txt')), false);
      assert.equal(audit.length, 2);
      for (const entry of audit) {
        assert.equal(entry.decision, 'deny');
        assert.equal(entry.code, 'FSFT_TEAM_DISABLED');
        assert.equal(entry.mode, 'team');
        assert.equal(entry.teamEnabled, false);
      }
    },
  });

  const singleMode = await subRun('single', {
    policy: {
      version: 1, mode: 'single',
      appointments: [{
        id: 'lead', instanceId: '__SESSION__', runtimeName: 'lead', seat: 'lead',
        taskId: null, status: 'active', writeScopes: ['web/single-absent.html'], shell: false,
      }],
    },
    steps: () => (function* () {
      yield action('write', { file_path: 'web/single-absent.html', content: 'absent-single-ok\n' },
        { record: 'e-single:write' });
      yield expected('write', { file_path: 'web/outside.html', content: 'nope\n' },
        /^Error: \[FSFT_WRITE_OUT_OF_SCOPE\]/u);
      yield expected('pwsh', { command: 'Write-Output hi', description: 'try shell in single mode with team disabled' },
        /^Error: \[FSFT_SHELL_NOT_AUTHORIZED\]/u);
    })(),
    check: ({ env, audit }) => {
      assert.equal(readFileSync(join(env.workspaceRoot, 'web', 'single-absent.html'), 'utf8'), 'absent-single-ok\n');
      assert.equal(existsSync(join(env.workspaceRoot, 'web', 'outside.html')), false);
      assert.equal(audit.length, 3);
      for (const entry of audit) {
        assert.equal(entry.mode, 'single');
        assert.equal(entry.teamEnabled, false);
      }
      assert.equal(audit[0].decision, 'allow');
      assert.equal(audit[1].decision, 'deny');
      assert.equal(audit[1].code, 'FSFT_WRITE_OUT_OF_SCOPE');
      assert.equal(audit[2].decision, 'deny');
      assert.equal(audit[2].code, 'FSFT_SHELL_NOT_AUTHORIZED');
    },
  });

  return { teamMode, singleMode };
}

const report = {
  runtime: { node: process.version, platform: process.platform, dsh: dshPackage.version },
  scenarios: {
    A_teamDisabled: await runScenarioA(),
    B_midSessionDisable: await runScenarioB(),
    C_singleModeNoTeam: await runScenarioC(),
    D_unmatchedRoot: await runScenarioD(),
    E_agentTeamServiceDisabled: await runScenarioE(),
  },
};

const json = JSON.stringify(report, null, 2) + '\n';
if (evidencePath !== undefined) writeFileSync(evidencePath, json);
console.log(json.trimEnd());
