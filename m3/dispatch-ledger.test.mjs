import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dispatchLedger, sameDispatch } from './dispatch-ledger.mjs';
import { splitPlan, statusPlan } from './mvp-status.mjs';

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
