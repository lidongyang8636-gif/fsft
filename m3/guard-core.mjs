import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sameDispatch } from './dispatch-ledger.mjs';

export const ERROR_NAME = 'FsftGuardError';

const FILE_MUTATORS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const SHELL_TOOLS = new Set(['pwsh', 'bash']);
const MANAGED_TOOLS = new Set(['team_task_update', ...FILE_MUTATORS, ...SHELL_TOOLS]);

class PolicyError extends Error {}

export function isManagedTool(name) {
  return MANAGED_TOOLS.has(name);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getTask(tasks, id) {
  if (typeof id !== 'string') return undefined;
  if (tasks instanceof Map) return tasks.get(id);
  return isObject(tasks) ? tasks[id] : undefined;
}

function normalizeScopeKey(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return undefined;
  if (/[\x00-\x1f]/u.test(value)) return undefined;
  const portable = value.replaceAll('\\', '/');
  if (portable.startsWith('/') || /^[a-z]:\//iu.test(portable)) return undefined;
  const parts = portable.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined;
  if (parts.some(part => /[<>:"|?*]/u.test(part) || /[. ]$/u.test(part)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) return undefined;
  return parts.join('/').toLowerCase();
}

function normalizeTarget(workspaceRoot, raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0 || /[\x00-\x1f]/u.test(raw)) {
    return { ok: false, code: 'FSFT_INVALID_PATH', detail: '路径必须为非空单行文本' };
  }
  let rootReal;
  try {
    rootReal = realpathSync.native(workspaceRoot);
  } catch {
    return { ok: false, code: 'FSFT_PATH_OUTSIDE_WORKSPACE', detail: '工作区根不可解析' };
  }
  const requested = isAbsolute(raw) ? resolve(raw) : resolve(rootReal, raw);
  const lexical = relative(rootReal, requested);
  if (lexical === '' || isAbsolute(lexical) || lexical === '..' || lexical.startsWith('..' + sep)) {
    return { ok: false, code: 'FSFT_PATH_OUTSIDE_WORKSPACE', detail: raw };
  }
  try {
    let existing = requested;
    const suffix = [];
    while (!existsSync(existing)) {
      const parent = dirname(existing);
      if (parent === existing) break;
      suffix.unshift(basename(existing));
      existing = parent;
    }
    const canonical = join(realpathSync.native(existing), ...suffix);
    const local = relative(rootReal, canonical);
    if (local === '' || isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) {
      return { ok: false, code: 'FSFT_PATH_OUTSIDE_WORKSPACE', detail: raw };
    }
    const key = normalizeScopeKey(local.split(sep).join('/'));
    if (key === undefined) {
      return { ok: false, code: 'FSFT_INVALID_PATH', detail: raw };
    }
    return { ok: true, key, display: local.split(sep).join('/') };
  } catch {
    return { ok: false, code: 'FSFT_INVALID_PATH', detail: raw };
  }
}

function patchPaths(input) {
  if (typeof input !== 'string') return [];
  const prefixes = ['*** Add File: ', '*** Update File: ', '*** Delete File: ', '*** Move to: '];
  const paths = [];
  for (const line of input.split(/\r?\n/u)) {
    for (const prefix of prefixes) {
      if (!line.startsWith(prefix)) continue;
      const value = line.slice(prefix.length).trim();
      if (!value) return [];
      paths.push(value);
      break;
    }
  }
  return paths;
}

function mutationTargets(tool, args) {
  if (!isObject(args)) return undefined;
  if (tool === 'write' || tool === 'edit') {
    return typeof args.file_path === 'string' ? [args.file_path] : undefined;
  }
  if (tool === 'apply_patch') {
    const paths = patchPaths(args.input);
    return paths.length > 0 ? paths : undefined;
  }
  if (tool === 'str_replace_editor') {
    if (args.command === 'view') return [];
    return typeof args.path === 'string' ? [args.path] : undefined;
  }
  return undefined;
}

function activeSuccessor(policy, appointment) {
  return policy.appointments.some(other => other !== appointment
    && other.status === 'active'
    && other.seat === appointment.seat
    && other.taskId === appointment.taskId
    && other.instanceId !== appointment.instanceId);
}

function taskScopes(task) {
  if (!isObject(task) || !Array.isArray(task.writeScopes)) return undefined;
  const scopes = new Set();
  for (const raw of task.writeScopes) {
    const key = normalizeScopeKey(raw);
    if (key === undefined) return undefined;
    scopes.add(key);
  }
  return scopes;
}

function scopeOwners(policy, tasks, targetKey) {
  const owners = [];
  for (const appointment of policy.appointments) {
    if (appointment.status !== 'active') continue;
    const task = getTask(tasks, appointment.taskId);
    const scopes = taskScopes(task);
    if (scopes?.has(targetKey)) owners.push(appointment.runtimeName);
  }
  return owners;
}

function appointmentScopes(appointment) {
  if (!isObject(appointment) || !Array.isArray(appointment.writeScopes)) return undefined;
  const scopes = new Set();
  for (const raw of appointment.writeScopes) {
    const key = normalizeScopeKey(raw);
    if (key === undefined) return undefined;
    scopes.add(key);
  }
  return scopes;
}

function singleScopeOwners(policy, targetKey, registry) {
  const owners = [];
  for (const appointment of policy.appointments) {
    if (appointment.status !== 'active') continue;
    const seatRole = registry?.seats?.[appointment.seat];
    const role = registry?.roles?.[seatRole];
    if (typeof seatRole !== 'string' || !Array.isArray(role?.writes)) {
      return { error: true, owners: [] };
    }
    if (role.writes.length === 0) continue;
    const scopes = appointmentScopes(appointment);
    if (scopes === undefined) {
      return { error: true, owners: [] };
    }
    if (scopes.has(targetKey)) owners.push(appointment.runtimeName);
  }
  return { error: false, owners };
}

function evaluate({
  registry, workspaceRoot, policy, teamRoot, runtimeName, instanceId, tool, args, tasks, teamEnabled, tasksError,
}) {
  const actor = { instanceId, runtimeName };
  const allow = (extra = {}) => ({ managed: true, allow: true, actor, ...extra });
  const deny = (code, detail, extra = {}) => ({
    managed: true, allow: false, actor, ...extra,
    code, reason: '[' + code + '] ' + detail,
  });

  if (tool === 'str_replace_editor' && isObject(args) && args.command === 'view') {
    return { managed: false, allow: true, actor };
  }
  if (!isManagedTool(tool)) return { managed: false, allow: true, actor };
  if (!isObject(policy) || policy.version !== 1 || !Array.isArray(policy.appointments)) {
    return deny('FSFT_POLICY_INVALID', '任命台账格式无效');
  }
  const mode = policy.mode === undefined ? 'team' : policy.mode;
  if (mode !== 'team' && mode !== 'single') {
    return deny('FSFT_POLICY_INVALID', '台账模式无效：仅支持 team 或 single');
  }
  let bound = false;
  if (mode === 'team') {
    bound = policy.teamRoot !== undefined || policy.dispatches !== undefined;
    if (bound && (typeof policy.teamRoot !== 'string' || policy.teamRoot.length === 0 || !Array.isArray(policy.dispatches))) {
      return deny('FSFT_POLICY_INVALID', '派单台账格式无效');
    }
    if (bound && teamRoot !== policy.teamRoot) return deny('FSFT_TEAM_MISMATCH', '调用者不属于该 Team');
  } else {
    if (policy.dispatches !== undefined) {
      return deny('FSFT_POLICY_INVALID', '单会话模式不接受派单台账 dispatches');
    }
    if (typeof policy.teamRoot !== 'string' || policy.teamRoot.length === 0) {
      return deny('FSFT_POLICY_INVALID', '单会话台账缺少有效的 teamRoot');
    }
    if (teamRoot !== policy.teamRoot) {
      return deny('FSFT_TEAM_MISMATCH', '调用者不属于该会话台账');
    }
  }
  if (typeof instanceId !== 'string' || instanceId.length === 0
    || typeof runtimeName !== 'string' || runtimeName.length === 0) {
    return deny('FSFT_IDENTITY_UNAVAILABLE', '无法确认调用实例或运行时名称');
  }

  const matching = policy.appointments.filter(item => item.instanceId === instanceId);
  if (matching.length === 0) {
    if (policy.appointments.some(item => item.runtimeName === runtimeName && item.status === 'active')) {
      return deny('FSFT_INSTANCE_MISMATCH', '名称命中但实例 ID 未绑定到该任命');
    }
    return deny('FSFT_APPOINTMENT_MISSING', '该实例没有任命记录');
  }
  if (matching.length > 1) {
    return deny('FSFT_APPOINTMENT_AMBIGUOUS', '同一实例存在多条任命记录');
  }
  const appointment = matching[0];
  if (appointment.runtimeName !== runtimeName) {
    return deny('FSFT_INSTANCE_MISMATCH', '任命绑定的运行时名称与当前实例不符');
  }
  if (appointment.status === 'revoked') {
    if (activeSuccessor(policy, appointment)) {
      return deny('FSFT_OLD_INSTANCE', '席位已由新实例接任，旧实例任命已撤销');
    }
    return deny('FSFT_APPOINTMENT_REVOKED', '任命已撤销');
  }
  if (appointment.status !== 'active') {
    return deny('FSFT_APPOINTMENT_ENDED', '任命已结束或状态无效');
  }

  const seatRole = registry?.seats?.[appointment.seat];
  const role = registry?.roles?.[seatRole];
  if (typeof seatRole !== 'string' || !Array.isArray(role?.writes)) {
    return deny('FSFT_POLICY_INVALID', '任命席位不在角色注册表中');
  }
  const roleWrites = role.writes;
  const base = {
    appointmentId: appointment.id,
    seat: appointment.seat,
    role: seatRole,
    taskId: appointment.taskId ?? null,
    mode,
  };

  if (mode === 'team') {
    if (teamEnabled !== true) {
      return deny('FSFT_TEAM_DISABLED', '当前会话未启用 Agent Team，禁止执行受管操作', base);
    }
    if (typeof tasksError === 'string' && tasksError.length > 0) {
      return deny('FSFT_TASK_UNAVAILABLE', '无法读取 Team 任务板：' + tasksError, base);
    }
  }

  if (tool === 'team_task_update') {
    if (mode === 'single') {
      return deny('FSFT_TEAM_DISABLED', '单会话模式未启用 Agent Team，禁止修改 Team 任务板', base);
    }
    if (roleWrites.length === 0) {
      return deny('FSFT_READ_ONLY', appointment.seat + ' 为只读席位，不能修改任务状态', base);
    }
    if (isObject(args) && args.action === 'complete' && seatRole !== 'lead') {
      return deny('FSFT_EARLY_CLOSE', '任务只能由 Lead 验收后关闭', base);
    }
    if (isObject(args) && args.action === 'reopen' && seatRole !== 'lead') {
      return deny('FSFT_REOPEN_FORBIDDEN', '任务只能由 Lead 暂停后重开', base);
    }
    if (bound && args?.action === 'reopen') {
      const task = getTask(tasks, args.task_id);
      const row = policy.dispatches.find(item => item.taskId === args.task_id);
      // 验收记录绑定在关单前的 in_progress 版本；Lead 关单会令 revision 再加 1。
      if (!sameDispatch(row, task) || !row.acceptance
        || row.acceptance.revision + 1 !== task.revision || args.expected_revision !== task.revision
        || task.status !== 'completed') {
        return deny('FSFT_REOPEN_INVALID', '重开须针对已验收并关闭的当前版本', base);
      }
    }
    if (bound && args?.action === 'complete') {
      const task = getTask(tasks, args.task_id);
      const row = policy.dispatches.find(item => item.taskId === args.task_id);
      if (!sameDispatch(row, task) || row.acceptance?.revision !== task.revision
        || args.expected_revision !== task.revision || task.status !== 'in_progress') {
        return deny('FSFT_ACCEPTANCE_REQUIRED', '关单须关联当前版本的验收记录', base);
      }
    }
    if (bound && seatRole !== 'lead' && (args?.task_id !== appointment.taskId
      || !['claim', 'release'].includes(args?.action))) {
      return deny('FSFT_DISPATCH_MISMATCH', '任务状态操作超出本次派单', base);
    }
    return allow(base);
  }

  if (FILE_MUTATORS.has(tool)) {
    if (roleWrites.length === 0) {
      return deny('FSFT_READ_ONLY', appointment.seat + ' 为只读席位，不能修改文件', base);
    }
    const targets = mutationTargets(tool, args);
    if (targets === undefined || targets.length === 0) {
      return deny('FSFT_INVALID_TOOL_ARGS', tool + ' 缺少可核验的目标路径', base);
    }
    const normalized = targets.map(raw => normalizeTarget(workspaceRoot, raw));
    for (const result of normalized) {
      if (!result.ok) return deny(result.code, result.detail, base);
    }
    const targetKeys = [...new Set(normalized.map(item => item.key))];
    base.targets = normalized.map(item => item.display);

    if (mode === 'single') {
      const scopes = appointmentScopes(appointment);
      if (scopes === undefined) {
        return deny('FSFT_POLICY_INVALID', '单会话任命缺少有效的 writeScopes', base);
      }
      for (const key of targetKeys) {
        if (!scopes.has(key)) {
          return deny('FSFT_WRITE_OUT_OF_SCOPE', key + ' 不在本任命的写域内', base);
        }
      }
      for (const key of targetKeys) {
        const result = singleScopeOwners(policy, key, registry);
        if (result.error) {
          return deny('FSFT_POLICY_INVALID', '活动任命的 writeScopes 格式无效', base);
        }
        if (result.owners.length > 1) {
          return deny('FSFT_SCOPE_CONFLICT', key + ' 同时被活动任命覆盖：' + result.owners.join(' / '), base);
        }
      }
      return allow(base);
    }

    if (seatRole === 'lead') return allow(base);

    const task = getTask(tasks, appointment.taskId);
    if (!task) {
      return deny('FSFT_TASK_UNAVAILABLE', '任命关联的任务不存在或任务板不可用', base);
    }
    if (task.status !== 'in_progress' || task.owner !== runtimeName) {
      return deny('FSFT_TASK_NOT_ACTIVE',
        '任务须为 in_progress 且 owner 与本实例一致（当前 ' + task.status + ' / ' + (task.owner ?? 'none') + '）', base);
    }
    if (bound && (task.ownerId !== instanceId
      || !sameDispatch(policy.dispatches.find(row => row.taskId === task.id), task))) {
      return deny('FSFT_DISPATCH_MISMATCH', '任务板与获批派单或实例不一致', base);
    }
    const scopes = taskScopes(task);
    if (scopes === undefined) {
      return deny('FSFT_POLICY_INVALID', '任务写域格式无效', base);
    }
    for (const key of targetKeys) {
      if (!scopes.has(key)) {
        return deny('FSFT_WRITE_OUT_OF_SCOPE', key + ' 不在本任命的任务写域内', base);
      }
    }
    for (const key of targetKeys) {
      const owners = scopeOwners(policy, tasks, key);
      if (owners.length > 1) {
        return deny('FSFT_SCOPE_CONFLICT', key + ' 同时被活动任命覆盖：' + owners.join(' / '), base);
      }
    }
    return allow(base);
  }

  if (SHELL_TOOLS.has(tool)) {
    if (roleWrites.length === 0) return deny('FSFT_READ_ONLY', appointment.seat + ' 为只读席位，不能执行命令', base);
    if (mode === 'team' && seatRole === 'lead') return allow(base);
    if (appointment.shell !== true) {
      return deny('FSFT_SHELL_NOT_AUTHORIZED', '本任命未授权命令执行，文件写域无法约束 shell 路径', base);
    }
    return allow(base);
  }

  return { managed: false, allow: true, actor };
}

export function authorize(input) {
  try {
    return evaluate(input);
  } catch (error) {
    return {
      managed: true,
      allow: false,
      actor: { instanceId: input?.instanceId, runtimeName: input?.runtimeName },
      code: 'FSFT_GUARD_ERROR',
      reason: '[FSFT_GUARD_ERROR] 守卫判定异常：' + (error instanceof Error ? error.message : String(error)),
    };
  }
}
