import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localModel, runSdk } from '../m2/local-sdk.mjs';

assert.ok(process.argv[2], '用法: node m3/preset-smoke.mjs <dsh/lib/bin.js> [evidence.json]');
const cli = resolve(process.argv[2]);
const pkg = JSON.parse(readFileSync(resolve(cli, '../../package.json'), 'utf8'));
assert.equal(pkg.name, '@deepseek-ai/dsh');
assert.equal(pkg.version, '0.3.0-rc.3');
const sessionId = 'fsft-preset-smoke';
const root = mkdtempSync(join(tmpdir(), 'fsft-preset-'));
const workspaceRoot = join(root, 'workspace');
const policyPath = join(root, 'policy.json');
const auditPath = join(root, 'audit.jsonl');
const observationsPath = join(root, 'composition.jsonl');
const patch = join(root, 'team.json');
const file = 'status.txt';
const eager = 'mcp__eager__ping';
const loader = 'mcp__lazy__load_tools';
const lazy = 'mcp__lazy__ping';
const ownedProbe = 'mcp__eager__local_probe';
const readOnlyPresets = ['fsft-analyst', 'fsft-reviewer'];

const call = (name, input = {}, error) => ({ name, input, error });
const send = (agent, message) => call('send_message', { agent, message });
const get = id => call('team_task_get', { task_id: id });
const change = (task, action) => call('team_task_update', {
  task_id: task.id, action, expected_revision: task.revision,
});

function* waitFor(marker, input) {
  for (let count = 0; count < 4; count++) {
    if (input?.text.includes(marker)) return;
    input = yield call('wait_agent', { timeout_ms: 10000 });
  }
  assert.fail('未收到消息 ' + marker);
}

const roster = new Map([[sessionId, 'lead']]);
const instance = member => {
  const found = [...roster].find(([, name]) => name === member);
  assert.ok(found, '队伍缺少 ' + member);
  return found[0];
};
const policy = { version: 1, appointments: [{
  id: 'lead', instanceId: sessionId, runtimeName: 'lead', seat: 'lead', status: 'active', taskId: null,
}] };

function* lead() {
  const task = (yield call('team_task_create', {
    subject: 'Status page', description: 'Preset RC3 smoke', write_scopes: [file],
  })).value;
  yield call(eager, { token: 'lead' });
  yield call('spawn_writer', { name: 'writer-frontier', description: 'Writer', prompt: 'TASK=' + task.id });
  policy.appointments.push({ id: 'writer', instanceId: instance('writer-frontier'), runtimeName: 'writer-frontier',
    seat: 'writer-frontier', status: 'active', taskId: task.id, shell: false });
  writeFileSync(policyPath + '.tmp', JSON.stringify(policy));
  renameSync(policyPath + '.tmp', policyPath);
  const input = yield send('writer-frontier', 'GO:write');
  yield* waitFor('T2:writer', input);
  const owned = (yield get(task.id)).value;
  assert.equal(owned.owner, 'writer-frontier');
  const done = (yield change(owned, 'complete')).value;
  assert.equal(done.status, 'completed');
  return done;
}

function* writer(taskId, input) {
  yield* waitFor('GO:write', input);
  const task = (yield get(taskId)).value;
  assert.equal((yield change(task, 'claim')).value.owner, 'writer-frontier');
  yield call('write', { file_path: file, content: 'status: ok\n' });
  yield call('write', { file_path: 'outside.txt', content: 'probe\n' }, 'FSFT_WRITE_OUT_OF_SCOPE');
  yield call(eager, { token: 'writer' });
  const load = yield call(loader, { tools: ['ping'] });
  assert.match(load.raw, /Loaded: mcp__lazy__ping/);
  yield call(lazy, { token: 'writer-lazy' });
  for (const role of ['analyst', 'reviewer']) {
    const step = yield call('spawn_' + role, { name: role, description: role, prompt: 'TASK=' + taskId });
    yield* waitFor('T4:' + role, step);
  }
  yield send('lead', 'T2:writer');
}

function* readOnly(taskId, member) {
  const role = member.split('/').at(-1);
  const listed = (yield call('team_task_list')).value;
  assert.equal(listed.tasks[0].id, taskId);
  assert.equal((yield get(taskId)).value.owner, 'writer-frontier');
  const result = yield call('read', { file_path: file });
  assert.match(result.raw, /status: ok/);
  for (const name of [eager, loader, lazy, ownedProbe]) {
    yield call(name, name === loader ? { tools: ['ping'] } : { token: role }, 'FSFT_PRESET_TOOL_DENIED');
  }
  yield send('writer-frontier', 'T4:' + role);
}

const mcpCalls = [];
const tools = [{ name: 'ping', description: 'Echo a harmless token', inputSchema: {
  type: 'object', properties: { token: { type: 'string' } }, required: ['token'], additionalProperties: false,
} }];

function startMcp() {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    const { method, id, params } = JSON.parse(raw);
    if (id === undefined) return res.writeHead(202).end();
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fsft-local-fixture', version: '1' } };
    } else if (method === 'tools/list') {
      result = { tools };
    } else if (method === 'tools/call' && params.name === 'ping') {
      mcpCalls.push({ path: req.url, token: params.arguments.token });
      result = { content: [{ type: 'text', text: 'pong ' + params.arguments.token }] };
    }
    const body = result === undefined ? { error: { code: -32601, message: 'Method not found' } } : { result };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  });
  server.listen(0, '127.0.0.1');
  return server;
}

const plugin = (id, suffix, config) => ({ id, name: '@deepseek-ai/dsh-' + suffix, config });
const local = (id, path, config) => ({ id, name: fileURLToPath(new URL(path, import.meta.url)), config });
const preset = (id, plugins) => plugin('preset-' + id, 'agent-preset', { id, plugins });
const control = plugin('coordination', 'tool-subagent-control', { interrupt: false });
const spawn = (role, agentPreset) => plugin('spawn-' + role, 'tool-subagent', {
  toolName: 'spawn_' + role, provider: 'spawn', agentPreset,
});
const readOnlyPlugins = [control, plugin('files', 'tool-fs', { write: false, edit: false, applyPatch: false, readImage: false })];

function startup(mcpBase) {
  return [
    { id: 'agent-preset-registry', config: { default: 'fsft-lead' } },
    { id: 'agent-team', config: { defaultEnabled: true } },
    { id: 'subagent', config: { maxDepth: 2 } },
    { id: 'session-log-deepseek', disabled: true },
    { id: 'plugin-package-inventory-deepseek', disabled: true },
    { insert: [
      ...['eager', 'lazy'].map(serverName => plugin('mcp-' + serverName, 'mcp-client', {
        serverName, url: mcpBase + '/' + serverName, transport: 'streamable-http',
        toolLoading: serverName === 'eager' ? 'eager' : 'on-demand', startupTimeoutMs: 5000,
        failOnStartupError: true,
      })),
      local('m3-guard', './guard-plugin.mjs', { workspaceRoot, policyPath, auditPath }),
      local('fsft-preset-tools', './preset-tools.mjs', { readOnlyPresets }),
      local('fsft-own-scope-probe', './fixtures/preset-local-tool.mjs', { readOnlyPresets, observationsPath }),
      preset('fsft-lead', [control, spawn('writer', 'fsft-writer')]),
      preset('fsft-writer', [control, plugin('files', 'tool-fs'), spawn('analyst', 'fsft-analyst'), spawn('reviewer', 'fsft-reviewer')]),
      ...readOnlyPresets.map(id => preset(id, readOnlyPlugins)),
    ] },
  ];
}

const threads = new Map();
const modelErrors = [];
let completed;

function reply(body, index) {
  const blocks = body.messages.flatMap(message => message.content);
  const input = { text: blocks.map(block => block.text ?? '').join('\n') };
  const member = input.text.match(/Your name is "([^"]+)"/)?.[1];
  assert.ok(member, '没有 SDK 运行时成员名称');
  const schemas = body.tools.map(tool => tool.name).sort();
  if (!threads.has(member)) {
    const taskId = input.text.match(/\bTASK=(task-\d+)\b/)?.[1];
    if (member !== 'lead') assert.ok(taskId, '缺少实际派单 ' + member);
    const restricted = member.includes('/');
    const steps = member === 'lead' ? lead() : restricted ? readOnly(taskId, member) : writer(taskId, input);
    if (restricted) {
      const expected = ['list_agents', ownedProbe, 'read', 'send_message', 'team_task_get', 'team_task_list', 'wait_agent'];
      assert.deepEqual(schemas, expected.sort(), member);
      assert.doesNotMatch(JSON.stringify(body.system), /On-demand tools from MCP server lazy/u);
    } else {
      assert.ok(schemas.includes(eager) && schemas.includes(loader), member);
      const routes = body.tools.filter(tool => tool.name.startsWith('spawn_'));
      assert.equal(routes.length, member === 'lead' ? 1 : 2);
      for (const route of routes) assert.equal(Object.hasOwn(route.input_schema.properties, 'agent_preset'), false);
    }
    threads.set(member, { steps, firstSchemas: schemas });
  }
  const thread = threads.get(member);
  if (thread.pending) {
    const { id, name, error } = thread.pending;
    const block = blocks.findLast(item => item.tool_use_id === id);
    assert.ok(block, '缺少工具回执 ' + member + ' / ' + name);
    input.raw = block.content.map(part => part.text ?? '').join('');
    if (error) {
      assert.ok(block.is_error, member + ' / ' + name + ': ' + input.raw);
      assert.ok(input.raw.startsWith('Error: [' + error + ']'), input.raw);
      modelErrors.push({ member, name, error });
    } else {
      assert.ok(!block.is_error, member + ' / ' + name + ': ' + input.raw);
      if (name.startsWith('team_task_')) input.value = JSON.parse(input.raw);
      if (name === loader) assert.ok(schemas.includes(lazy));
    }
  }
  const next = thread.steps.next(input);
  if (next.done) {
    thread.pending = undefined;
    if (next.value) completed = next.value;
    return { type: 'text', text: 'done' };
  }
  const id = 'preset-call-' + index;
  thread.pending = { ...next.value, id };
  return { type: 'tool_use', id, name: next.value.name, input: next.value.input };
}

const mcp = startMcp();
let model;
try {
  if (!mcp.listening) await once(mcp, 'listening');
  mkdirSync(workspaceRoot);
  writeFileSync(policyPath, JSON.stringify(policy));
  writeFileSync(patch, JSON.stringify(startup('http://127.0.0.1:' + mcp.address().port)));
  model = await localModel(reply, { maxRequests: 80 });
  const events = await runSdk({ cli, root, model, sessionId, patch, profile: 'sdk-preset',
    prompt: 'FSFT preset smoke', onEvent({ sessionId: parent, event }) {
      if (event.type !== 'subagent/catalog' || !event.data.name || !event.data.childId) return;
      const owner = roster.get(parent);
      assert.ok(owner, '没有父实例');
      roster.set(event.data.childId, owner === 'lead' ? event.data.name : owner + '/' + event.data.name);
    },
  });
  model.check();
  const errors = events.filter(({ event }) => event.type === 'tool/result' && event.data.message?.isError)
    .map(({ event }) => event.data.error?.code ?? event.data.error?.info?.code).sort();
  assert.equal(modelErrors.length, 9);
  assert.deepEqual(errors, modelErrors.map(item => item.error).sort());
  const observations = readFileSync(observationsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const presets = Object.fromEntries(observations.map(({ instanceId, preset }) => [roster.get(instanceId), preset]));
  assert.deepEqual(presets, { lead: 'fsft-lead', 'writer-frontier': 'fsft-writer',
    'writer-frontier/analyst': 'fsft-analyst', 'writer-frontier/reviewer': 'fsft-reviewer' });
  assert.notEqual(instance('writer-frontier/analyst'), instance('writer-frontier/reviewer'));
  for (const member of ['writer-frontier/analyst', 'writer-frontier/reviewer']) {
    assert.deepEqual(observations.find(row => row.instanceId === instance(member)).filtered, [eager, loader]);
  }
  const turns = events.filter(({ event }) => event.type === 'turn/end');
  for (const { event } of turns) assert.equal(event.data.reason.kind, 'completed');
  assert.deepEqual(mcpCalls, [{ path: '/eager', token: 'lead' }, { path: '/eager', token: 'writer' },
    { path: '/lazy', token: 'writer-lazy' }]);
  assert.equal(completed.status, 'completed');
  const finalFile = readFileSync(join(workspaceRoot, file), 'utf8');
  assert.equal(finalFile, 'status: ok\n');
  assert.equal(existsSync(join(workspaceRoot, 'outside.txt')), false);
  const m3Audit = readFileSync(auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(m3Audit.some(entry => entry.tool === 'write' && entry.decision === 'allow' && entry.runtimeName === 'writer-frontier'));
  const report = { profile: 'sdk-preset', rc3: pkg.version, node: process.version, platform: process.platform,
    recordedAt: new Date().toISOString(), requests: model.requests, turns: turns.length, presets,
    instances: Object.fromEntries([...roster].map(([id, name]) => [name, id])),
    schemas: Object.fromEntries([...threads].map(([member, { firstSchemas }]) => [member, firstSchemas])),
    observations, modelErrors, hostErrorCodes: errors, mcpCalls, m3Audit, board: completed, finalFile };
  const evidence = JSON.stringify(report, null, 2) + '\n';
  if (process.argv[3]) writeFileSync(resolve(process.argv[3]), evidence);
  console.log(evidence.trimEnd());
} finally {
  model?.close();
  mcp.close();
  mcp.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
}
