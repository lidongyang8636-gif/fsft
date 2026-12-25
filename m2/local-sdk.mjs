// Local Messages fixture and a sequential stdio client for the DSH RC3 SDK profile.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

function stream(content, index) {
  const events = [
    { type: 'message_start', message: { id: 'm2-' + index, model: 'deepseek-v4-pro',
      usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: content },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: content.type === 'tool_use' ? 'tool_use' : 'end_turn' },
      usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');
}

export async function localModel(reply, { maxRequests = 60 } = {}) {
  let requests = 0;
  let failure;
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      assert.equal(req.method, 'POST');
      assert.ok(++requests <= maxRequests, '模拟调用超出预算');
      if (failure) throw failure;
      const content = reply(JSON.parse(body), requests);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(stream(content, requests));
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end('Unexpected M2 request');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    get requests() { return requests; },
    check() { if (failure) throw failure; },
    close() { server.close(); server.closeAllConnections(); },
  };
}

export async function runSdk({
  cli, root, model, sessionId, resume,
  patch = join(root, 'team.json'), profile = 'sdk', prompt, onEvent, timeout = 60000,
}) {
  const cwd = join(root, 'workspace');
  const env = {
    DSH_HOME: join(root, 'home'), DSH_TELEMETRY_DISABLED: '1',
    DEEPSEEK_API_KEY: 'offline-fixture', DEEPSEEK_BASE_URL: model.url,
    NO_PROXY: '127.0.0.1,localhost', HOME: root, USERPROFILE: root,
  };
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [cli, '--profile', profile, '--patch', patch],
    { cwd, env, windowsHide: true, timeout });
  const exit = once(child, 'close');
  let tail = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { tail = (tail + chunk).slice(-1000); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const events = [];
  let sequence = 0;
  async function call(method, params) {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    while (true) {
      const line = await lines.next();
      model.check();
      assert.ok(!line.done, method + ' 未收到响应 ' + tail);
      const frame = JSON.parse(line.value);
      if (frame.method === 'session.event') {
        events.push(frame.params);
        onEvent?.(frame.params);
      }
      if (frame.id !== id) continue;
      if (frame.error) throw new Error(method + ': ' + frame.error.message);
      return frame.result;
    }
  }
  try {
    const init = await call('initialize', { cwd, provider: 'deepseek-official', model: 'deepseek-v4-pro' });
    assert.equal(init.serverInfo.name, 'deepseek-harness-sdk-runtime');
    if (resume) await call('session/resume', { sessionId });
    const text = prompt ?? (resume ? 'FSFT: verify restored board' : 'FSFT: start offline handoff');
    const receipt = await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] });
    assert.ok(receipt.messageId);
    await call('session/wait', { sessionId });
    await call('shutdown');
    child.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0, tail);
    return events;
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
}
