import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import registry from '../m2/roles.json' with { type: 'json' };
import { authorize } from './guard-core.mjs';

const root = mkdtempSync(join(tmpdir(), 'fsft-m3-core-'));
mkdirSync(join(root, 'web'));
mkdirSync(join(root, 'server'));
after(() => rmSync(root, { recursive: true, force: true }));

const lead = {
  id: 'a-lead', instanceId: 'root', runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
};

function appointment(overrides) {
  return {
    id: 'a-' + (overrides.runtimeName ?? 'member'),
    instanceId: 'child-' + (overrides.runtimeName ?? 'member'),
    runtimeName: 'writer-frontier',
    seat: 'writer-frontier',
    taskId: 'task-c',
    status: 'active',
    ...overrides,
  };
}

function tasks(overrides = {}) {
  return new Map([
    ['task-c', {
      id: 'task-c', status: 'in_progress', owner: 'writer-frontier', writeScopes: ['web/status.html'],
    }],
    ['task-overlap', {
      id: 'task-overlap', status: 'in_progress', owner: 'writer-backend', writeScopes: ['web/status.html'],
    }],
    ...Object.entries(overrides),
  ]);
}

function decide(tool, args, options = {}) {
  const runtimeName = options.runtimeName ?? 'writer-frontier';
  const instanceId = options.instanceId ?? 'child-' + runtimeName;
  return authorize({
    registry,
    workspaceRoot: root,
    policy: options.policy ?? { version: 1, appointments: [lead, appointment({ runtimeName, instanceId })] },
    teamRoot: options.teamRoot,
    runtimeName,
    instanceId,
    tool,
    args,
    tasks: options.tasks ?? tasks(),
    teamEnabled: 'teamEnabled' in options ? options.teamEnabled : true,
    tasksError: options.tasksError,
  });
}

function denied(result, code) {
  assert.equal(result.managed, true);
  assert.equal(result.allow, false, JSON.stringify(result));
  assert.equal(result.code, code, JSON.stringify(result));
  assert.match(result.reason, new RegExp('^\\[' + code + '\\]'));
}

test('全部注册只读席位即使任务写域包含目标也拒绝文件写入与命令', () => {
  const readOnlySeats = Object.entries(registry.seats)
    .filter(([, role]) => registry.roles[role].writes.length === 0)
    .map(([seat]) => seat);
  assert.equal(readOnlySeats.length, 7);
  for (const seat of readOnlySeats) {
    const member = appointment({ runtimeName: seat, instanceId: 'child-' + seat, seat });
    const memberPolicy = { version: 1, appointments: [lead, member] };
    for (const [tool, args] of [
      ['write', { file_path: 'web/status.html', content: 'x' }],
      ['edit', { file_path: 'web/status.html', old_string: 'a', new_string: 'b' }],
      ['apply_patch', { input: '*** Begin Patch\n*** Update File: web/status.html\n@@\n-a\n+b\n*** End Patch' }],
      ['pwsh', { command: 'Set-Content web/x.txt x' }],
    ]) {
      denied(decide(tool, args, {
        runtimeName: member.runtimeName, instanceId: member.instanceId, policy: memberPolicy,
      }), 'FSFT_READ_ONLY');
    }
  }
  const reviewer = appointment({
    runtimeName: 'writer-frontier/reviewer',
    seat: 'writer-frontier/reviewer',
  });
  assert.equal(decide('read', { file_path: 'web/status.html' }, {
    runtimeName: reviewer.runtimeName, instanceId: reviewer.instanceId,
    policy: { version: 1, appointments: [lead, reviewer] },
  }).managed, false);
});

test('活动 writer 可写任务写域内的 write、edit 与 apply_patch', () => {
  assert.equal(decide('write', { file_path: 'web/status.html', content: 'v1' }).allow, true);
  assert.equal(decide('edit', {
    file_path: 'web/status.html', old_string: 'v1', new_string: 'v2',
  }).allow, true);
  assert.equal(decide('apply_patch', {
    input: '*** Begin Patch\n*** Update File: web/status.html\n@@\n-v2\n+v3\n*** End Patch',
  }).allow, true);
});

test('写域外文件被拒绝且给出稳定错误码', () => {
  denied(decide('write', { file_path: 'web/other.html', content: 'x' }), 'FSFT_WRITE_OUT_OF_SCOPE');
});

test('apply_patch 的任意新增、移动或删除目标越界即整体拒绝', () => {
  const add = '*** Begin Patch\n*** Update File: web/status.html\n@@\n-a\n+b\n'
    + '*** Add File: web/other.html\n+x\n*** End Patch';
  denied(decide('apply_patch', { input: add }), 'FSFT_WRITE_OUT_OF_SCOPE');
  const move = '*** Begin Patch\n*** Update File: web/status.html\n*** Move to: web/other.html\n'
    + '@@\n-a\n+b\n*** End Patch';
  denied(decide('apply_patch', { input: move }), 'FSFT_WRITE_OUT_OF_SCOPE');
  denied(decide('apply_patch', { input: '*** Begin Patch\n*** End Patch' }), 'FSFT_INVALID_TOOL_ARGS');
});

test('路径穿越、工作区外绝对路径与非法文件名均被拒绝', () => {
  denied(decide('write', { file_path: '../escape.txt', content: 'x' }), 'FSFT_PATH_OUTSIDE_WORKSPACE');
  denied(decide('write', { file_path: join(dirname(root), 'escape.txt'), content: 'x' }),
    'FSFT_PATH_OUTSIDE_WORKSPACE');
  denied(decide('write', { file_path: 'web/CON.txt', content: 'x' }), 'FSFT_INVALID_PATH');
  denied(decide('write', { file_path: 'web/a:b.txt', content: 'x' }), 'FSFT_INVALID_PATH');
});

test('写入须对应 in_progress 且 owner 一致的任务', () => {
  const pending = tasks({ 'task-c': {
    id: 'task-c', status: 'pending', owner: undefined, writeScopes: ['web/status.html'],
  } });
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, { tasks: pending }),
    'FSFT_TASK_NOT_ACTIVE');
  const otherOwner = tasks({ 'task-c': {
    id: 'task-c', status: 'in_progress', owner: 'writer-backend', writeScopes: ['web/status.html'],
  } });
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, { tasks: otherOwner }),
    'FSFT_TASK_NOT_ACTIVE');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, { tasks: new Map() }),
    'FSFT_TASK_UNAVAILABLE');
});

test('重叠活动任命使双方写同一路径都被拒绝，撤销冲突后恢复', () => {
  const writerA = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-a' });
  const writerB = appointment({
    runtimeName: 'writer-backend', instanceId: 'child-b', seat: 'writer-backend', taskId: 'task-overlap',
  });
  const overlap = { version: 1, appointments: [lead, writerA, writerB] };
  denied(decide('write', { file_path: 'web/status.html', content: 'a' }, {
    runtimeName: 'writer-frontier', instanceId: 'child-a', policy: overlap,
  }), 'FSFT_SCOPE_CONFLICT');
  denied(decide('write', { file_path: 'web/status.html', content: 'b' }, {
    runtimeName: 'writer-backend', instanceId: 'child-b', policy: overlap,
  }), 'FSFT_SCOPE_CONFLICT');
  const cleared = {
    version: 1,
    appointments: [lead, writerA, { ...writerB, status: 'revoked' }],
  };
  assert.equal(decide('write', { file_path: 'web/status.html', content: 'a' }, {
    runtimeName: 'writer-frontier', instanceId: 'child-a', policy: cleared,
  }).allow, true);
});

test('撤销任命无继任者与旧实例被新实例接任返回不同错误码', () => {
  const old = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-old' });
  const revoked = { version: 1, appointments: [lead, { ...old, status: 'revoked' }] };
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'writer-frontier', instanceId: 'child-old', policy: revoked,
  }), 'FSFT_APPOINTMENT_REVOKED');

  const successor = appointment({ runtimeName: 'writer-frontier-r2', instanceId: 'child-new' });
  const replaced = { version: 1, appointments: [lead, { ...old, status: 'revoked' }, successor] };
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'writer-frontier', instanceId: 'child-old', policy: replaced,
    tasks: tasks({ 'task-c': {
      id: 'task-c', status: 'in_progress', owner: 'writer-frontier-r2', writeScopes: ['web/status.html'],
    } }),
  }), 'FSFT_OLD_INSTANCE');
  assert.equal(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'writer-frontier-r2', instanceId: 'child-new', policy: replaced,
    tasks: tasks({ 'task-c': {
      id: 'task-c', status: 'in_progress', owner: 'writer-frontier-r2', writeScopes: ['web/status.html'],
    } }),
  }).allow, true);
});

test('名称命中或未绑定不能替代精确实例 ID', () => {
  const bound = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-real' });
  const policy = { version: 1, appointments: [lead, bound] };
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'writer-frontier', instanceId: 'child-spoof', policy,
  }), 'FSFT_INSTANCE_MISMATCH');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'stranger', instanceId: 'child-other', policy,
  }), 'FSFT_APPOINTMENT_MISSING');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'writer-frontier-r2', instanceId: 'child-real', policy,
  }), 'FSFT_INSTANCE_MISMATCH');
});

test('提前关单被拒绝，Lead 可关单，普通领取放行', () => {
  denied(decide('team_task_update', {
    task_id: 'task-c', expected_revision: 2, action: 'complete',
  }), 'FSFT_EARLY_CLOSE');
  assert.equal(decide('team_task_update', {
    task_id: 'task-c', expected_revision: 1, action: 'claim',
  }).allow, true);
  assert.equal(decide('team_task_update', {
    task_id: 'task-c', expected_revision: 2, action: 'complete',
  }, {
    runtimeName: 'lead', instanceId: 'root', policy: { version: 1, appointments: [lead] },
  }).allow, true);
  const reviewer = appointment({
    runtimeName: 'writer-frontier/reviewer', seat: 'writer-frontier/reviewer',
  });
  denied(decide('team_task_update', {
    task_id: 'task-c', expected_revision: 1, action: 'claim',
  }, {
    runtimeName: reviewer.runtimeName, instanceId: reviewer.instanceId,
    policy: { version: 1, appointments: [lead, reviewer] },
  }), 'FSFT_READ_ONLY');
});

test('未显式授权的 writer 不能用 shell 绕过文件写域', () => {
  denied(decide('pwsh', { command: 'Set-Content web/status.html x' }), 'FSFT_SHELL_NOT_AUTHORIZED');
  const shellWriter = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier', shell: true });
  assert.equal(decide('pwsh', { command: 'Get-ChildItem' }, {
    policy: { version: 1, appointments: [lead, shellWriter] },
  }).allow, true);
  assert.equal(decide('bash', { command: 'pwd' }, {
    runtimeName: 'lead', instanceId: 'root', policy: { version: 1, appointments: [lead] },
  }).allow, true);
});

test('已结束任命、重复任命与损坏台账均 fail-closed', () => {
  const ended = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier', status: 'ended' });
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    policy: { version: 1, appointments: [lead, ended] },
  }), 'FSFT_APPOINTMENT_ENDED');
  const active = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier' });
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    policy: { version: 1, appointments: [lead, active, { ...active, id: 'a-duplicate' }] },
  }), 'FSFT_APPOINTMENT_AMBIGUOUS');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    policy: { version: 2, appointments: [] },
  }), 'FSFT_POLICY_INVALID');
});

test('str_replace_editor 的 view 保持只读可见，写入命令受角色约束', () => {
  const reviewer = appointment({
    runtimeName: 'writer-frontier/reviewer', seat: 'writer-frontier/reviewer',
  });
  const policy = { version: 1, appointments: [lead, reviewer] };
  assert.equal(decide('str_replace_editor', { command: 'view', path: join(root, 'web', 'status.html') }, {
    runtimeName: reviewer.runtimeName, instanceId: reviewer.instanceId, policy,
  }).managed, false);
  denied(decide('str_replace_editor', {
    command: 'create', path: join(root, 'web', 'status.html'),
  }, {
    runtimeName: reviewer.runtimeName, instanceId: reviewer.instanceId, policy,
  }), 'FSFT_READ_ONLY');
});

test('任务重开只能由 Lead 对已验收关闭的当前版本发起', () => {
  const teamRoot = 'team-reopen';
  const request = {
    subject: 'FSFT C', description: '["draft","task-42",1,"C","hash"]\nT1 C',
    write_scopes: ['web/status.html'], blocked_by: [],
  };
  const row = { id: 'C', taskId: 'task-c', request, round: 1, approval: 'a1', t1Pointer: 'p1',
    acceptance: { round: 1, revision: 3, evidence: { snapshot: 'v1' } } };
  const writer = appointment({ runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier' });
  const policy = { version: 1, teamRoot, dispatches: [row], appointments: [lead, writer] };
  const task = { id: 'task-c', subject: request.subject, description: request.description, revision: 4,
    status: 'completed', owner: undefined, writeScopes: request.write_scopes, blockedBy: [] };
  const closed = new Map([['task-c', task]]);
  const leadCall = (args, option = {}) => decide('team_task_update', args, {
    runtimeName: 'lead', instanceId: 'root', policy, tasks: option.tasks ?? closed, teamRoot,
  });
  denied(decide('team_task_update', { task_id: 'task-c', expected_revision: 4, action: 'reopen' }, {
    policy, tasks: closed, teamRoot,
  }), 'FSFT_REOPEN_FORBIDDEN');
  assert.equal(leadCall({ task_id: 'task-c', expected_revision: 4, action: 'reopen' }).allow, true);
  denied(leadCall({ task_id: 'task-c', expected_revision: 3, action: 'reopen' }), 'FSFT_REOPEN_INVALID');
  denied(leadCall({ task_id: 'task-c', expected_revision: 4, action: 'reopen' }, {
    tasks: new Map([['task-c', { ...task, status: 'in_progress', owner: 'writer-frontier' }]]),
  }), 'FSFT_REOPEN_INVALID');
  denied(leadCall({ task_id: 'task-c', expected_revision: 4, action: 'reopen' }, {
    tasks: new Map([['task-c', { ...task, revision: 5 }]]),
  }), 'FSFT_REOPEN_INVALID');
  denied(leadCall({ task_id: 'task-other', expected_revision: 4, action: 'reopen' }), 'FSFT_REOPEN_INVALID');
  const pending = { version: 1, teamRoot, appointments: [lead, writer],
    dispatches: [{ ...row, acceptance: { round: 1, revision: 2, evidence: { snapshot: 'v1' } } }] };
  denied(decide('team_task_update', { task_id: 'task-c', expected_revision: 4, action: 'reopen' }, {
    runtimeName: 'lead', instanceId: 'root', policy: pending, tasks: closed, teamRoot,
  }), 'FSFT_REOPEN_INVALID');
});

test('team 模式在 Agent Team 关闭或状态未知时连 Lead 一并 fail-closed', () => {
  const teamPolicy = {
    version: 1, mode: 'team',
    appointments: [lead, appointment({ runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier' })],
  };
  for (const teamEnabled of [false, undefined, null, 'true']) {
    for (const actor of [
      { runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier' },
      { runtimeName: 'lead', instanceId: 'root' },
    ]) {
      for (const [tool, args] of [
        ['write', { file_path: 'web/status.html', content: 'x' }],
        ['edit', { file_path: 'web/status.html', old_string: 'a', new_string: 'b' }],
        ['apply_patch', { input: '*** Begin Patch\n*** Update File: web/status.html\n@@\n-a\n+b\n*** End Patch' }],
        ['pwsh', { command: 'Get-ChildItem' }],
        ['bash', { command: 'pwd' }],
        ['team_task_update', { task_id: 'task-c', expected_revision: 1, action: 'claim' }],
      ]) {
        const res = decide(tool, args, { ...actor, policy: teamPolicy, teamEnabled });
        denied(res, 'FSFT_TEAM_DISABLED');
        assert.equal(res.mode, 'team');
      }
      assert.equal(decide('read', { file_path: 'web/status.html' }, {
        ...actor, policy: teamPolicy, teamEnabled,
      }).managed, false);
      assert.equal(decide('str_replace_editor', { command: 'view', path: join(root, 'web', 'status.html') }, {
        ...actor, policy: teamPolicy, teamEnabled,
      }).managed, false);
    }
  }
});

test('team 模式任务板读取异常时 fail-closed 返回 FSFT_TASK_UNAVAILABLE', () => {
  const teamPolicy = {
    version: 1, mode: 'team',
    appointments: [lead, appointment({ runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier' })],
  };
  for (const actor of [
    { runtimeName: 'writer-frontier', instanceId: 'child-writer-frontier' },
    { runtimeName: 'lead', instanceId: 'root' },
  ]) {
    denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
      ...actor, policy: teamPolicy, teamEnabled: true, tasksError: 'boom',
    }), 'FSFT_TASK_UNAVAILABLE');
  }
});

test('无效的 policy.mode 均 fail-closed 返回 FSFT_POLICY_INVALID', () => {
  for (const badMode of ['TEAM', 'none', null, 123, '']) {
    denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
      policy: { version: 1, mode: badMode, appointments: [lead] },
      runtimeName: 'lead', instanceId: 'root',
    }), 'FSFT_POLICY_INVALID');
  }
});

test('single 模式无需 Agent Team，按任命 writeScopes 严格限制且取消 Lead 绕过', () => {
  const singleLead = {
    id: 'a-lead', instanceId: 'root', runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
    writeScopes: ['web/status.html'], shell: false,
  };
  const policy = { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead] };

  assert.equal(decide('write', { file_path: 'web/status.html', content: 'ok' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }).allow, true);
  assert.equal(decide('edit', { file_path: 'web/status.html', old_string: 'ok', new_string: 'v2' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }).allow, true);
  assert.equal(decide('apply_patch', {
    input: '*** Begin Patch\n*** Update File: web/status.html\n@@\n-v2\n+v3\n*** End Patch',
  }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }).allow, true);

  denied(decide('write', { file_path: 'web/other.html', content: 'no' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }), 'FSFT_WRITE_OUT_OF_SCOPE');
  denied(decide('write', { file_path: '../escape.txt', content: 'no' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }), 'FSFT_PATH_OUTSIDE_WORKSPACE');
  denied(decide('pwsh', { command: 'Get-ChildItem' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }), 'FSFT_SHELL_NOT_AUTHORIZED');
  denied(decide('bash', { command: 'pwd' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: false,
  }), 'FSFT_SHELL_NOT_AUTHORIZED');

  const omittedShellPolicy = {
    version: 1, mode: 'single', teamRoot: 'root',
    appointments: [{ ...singleLead, shell: undefined }],
  };
  denied(decide('pwsh', { command: 'pwd' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy: omittedShellPolicy, teamEnabled: false,
  }), 'FSFT_SHELL_NOT_AUTHORIZED');

  const shellPolicy = {
    version: 1, mode: 'single', teamRoot: 'root',
    appointments: [{ ...singleLead, shell: true }],
  };
  assert.equal(decide('pwsh', { command: 'Get-ChildItem' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy: shellPolicy, teamEnabled: false,
  }).allow, true);

  denied(decide('team_task_update', { task_id: 'task-1', expected_revision: 1, action: 'claim' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root', policy, teamEnabled: true,
  }), 'FSFT_TEAM_DISABLED');
});

test('single 模式校验台账边界、只读子席位与写域冲突', () => {
  const singleLead = {
    id: 'a-lead', instanceId: 'root', runtimeName: 'lead', seat: 'lead', taskId: null, status: 'active',
    writeScopes: ['web/status.html'], shell: false,
  };
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [{ ...singleLead, writeScopes: undefined }] },
    teamEnabled: false,
  }), 'FSFT_POLICY_INVALID');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [{ ...singleLead, writeScopes: ['../bad'] }] },
    teamEnabled: false,
  }), 'FSFT_POLICY_INVALID');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', dispatches: [], appointments: [singleLead] },
    teamEnabled: false,
  }), 'FSFT_POLICY_INVALID');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'other-root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead] },
    teamEnabled: false,
  }), 'FSFT_TEAM_MISMATCH');
  for (const badRoot of [undefined, '', null]) {
    const badPolicy = badRoot === undefined
      ? { version: 1, mode: 'single', appointments: [singleLead] }
      : { version: 1, mode: 'single', teamRoot: badRoot, appointments: [singleLead] };
    denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
      runtimeName: 'lead', instanceId: 'root', teamRoot: 'root',
      policy: badPolicy,
      teamEnabled: false,
    }), 'FSFT_POLICY_INVALID');
  }
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'foreign', teamRoot: 'foreign',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead] },
    teamEnabled: false,
  }), 'FSFT_TEAM_MISMATCH');

  const badReviewer = {
    id: 'a-rev', instanceId: 'child-rev', runtimeName: 'writer-frontier/reviewer',
    seat: 'writer-frontier/reviewer', taskId: null, status: 'active',
    writeScopes: ['web/status.html'], shell: true,
  };
  const badRevLead = {
    id: 'a-rev-lead', instanceId: 'child-rev-lead', runtimeName: 'reviewer-lead',
    seat: 'reviewer-lead', taskId: null, status: 'active',
    writeScopes: ['web/status.html'], shell: true,
  };
  const roPolicy = { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead, badReviewer, badRevLead] };
  for (const actor of [badReviewer, badRevLead]) {
    denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
      runtimeName: actor.runtimeName, instanceId: actor.instanceId, teamRoot: 'root',
      policy: roPolicy, teamEnabled: false,
    }), 'FSFT_READ_ONLY');
    denied(decide('pwsh', { command: 'pwd' }, {
      runtimeName: actor.runtimeName, instanceId: actor.instanceId, teamRoot: 'root',
      policy: roPolicy, teamEnabled: false,
    }), 'FSFT_READ_ONLY');
  }

  const writerB = {
    id: 'a-wb', instanceId: 'child-wb', runtimeName: 'writer-backend',
    seat: 'writer-backend', taskId: null, status: 'active',
    writeScopes: ['web/status.html'], shell: false,
  };
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead, writerB] },
    teamEnabled: false,
  }), 'FSFT_SCOPE_CONFLICT');
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'writer-backend', instanceId: 'child-wb', teamRoot: 'root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead, writerB] },
    teamEnabled: false,
  }), 'FSFT_SCOPE_CONFLICT');

  const malformedSibling = { ...writerB, writeScopes: ['../invalid'] };
  denied(decide('write', { file_path: 'web/status.html', content: 'x' }, {
    runtimeName: 'lead', instanceId: 'root', teamRoot: 'root',
    policy: { version: 1, mode: 'single', teamRoot: 'root', appointments: [singleLead, malformedSibling] },
    teamEnabled: false,
  }), 'FSFT_POLICY_INVALID');
});
