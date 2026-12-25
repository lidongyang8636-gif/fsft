import { appendFileSync, readFileSync } from 'node:fs';
import registry from '../m2/roles.json' with { type: 'json' };
import { authorize, ERROR_NAME, isManagedTool } from './guard-core.mjs';

export const name = 'fsft-m3-guard';
export const inject = ['tools', 'subagents'];

function auditArguments(tool, args) {
  if (args === null || typeof args !== 'object') return {};
  if (tool === 'write' || tool === 'edit') {
    return { file_path: typeof args.file_path === 'string' ? args.file_path : null };
  }
  if (tool === 'apply_patch') {
    const lines = typeof args.input === 'string' ? args.input.split(/\r?\n/u) : [];
    return {
      headers: lines.filter(line => /^\*\*\* (?:Add|Update|Delete) File: |^\*\*\* Move to: /u.test(line)),
      chars: typeof args.input === 'string' ? args.input.length : 0,
    };
  }
  if (tool === 'str_replace_editor') {
    return {
      command: typeof args.command === 'string' ? args.command : null,
      path: typeof args.path === 'string' ? args.path : null,
    };
  }
  if (tool === 'pwsh' || tool === 'bash') {
    return { command: typeof args.command === 'string' ? args.command.slice(0, 240) : null };
  }
  if (tool === 'team_task_update') {
    return {
      task_id: typeof args.task_id === 'string' ? args.task_id : null,
      action: typeof args.action === 'string' ? args.action : null,
      expected_revision: Number.isInteger(args.expected_revision) ? args.expected_revision : null,
      owner: typeof args.owner === 'string' ? args.owner : null,
    };
  }
  return {};
}

function denial(reason, code) {
  return { reason, info: { name: ERROR_NAME, code } };
}

export function apply(ctx, config = {}) {
  for (const key of ['workspaceRoot', 'policyPath', 'auditPath']) {
    if (typeof config[key] !== 'string' || config[key].length === 0) {
      throw new Error('fsft-m3-guard: config.' + key + ' must be a non-empty path');
    }
  }
  const unmatchedRoot = config.unmatchedRoot ?? 'deny';
  if (unmatchedRoot !== 'deny' && unmatchedRoot !== 'passthrough') {
    throw new Error('fsft-m3-guard: config.unmatchedRoot must be "deny" or "passthrough"');
  }
  let sequence = 0;
  ctx.tools.guard((exec) => {
    if (!isManagedTool(exec.name)) return undefined;
    if (exec.name === 'str_replace_editor' && exec.arguments !== null
      && typeof exec.arguments === 'object' && exec.arguments.command === 'view') {
      return undefined;
    }
    let runtimeName;
    let teamRoot;
    if (exec.agent !== undefined) {
      try {
        runtimeName = ctx.subagents.namesOf(exec.agent).self;
      } catch {
        runtimeName = undefined;
      }
      try {
        teamRoot = ctx.subagents.rootOf(exec.agent).id;
      } catch {
        teamRoot = undefined;
      }
    }
    const agentTeams = ctx.get('agentTeams');
    let teamEnabled = false;
    let teamStatusError;
    if (agentTeams !== undefined && exec.agent !== undefined) {
      try {
        teamEnabled = agentTeams.isEnabled(exec.agent) === true;
      } catch (error) {
        teamEnabled = false;
        teamStatusError = error instanceof Error ? error.message : String(error);
      }
    }
    let policy;
    let policyError;
    try {
      policy = JSON.parse(readFileSync(config.policyPath, 'utf8').replace(/^\uFEFF/u, ''));
    } catch (error) {
      policyError = error instanceof Error ? error.message : String(error);
    }
    const policyMode = policyError === undefined
      ? (policy?.mode === undefined ? 'team' : policy.mode)
      : null;
    if (policyError === undefined
      && unmatchedRoot === 'passthrough'
      && policy !== null && typeof policy === 'object' && !Array.isArray(policy)
      && policy.version === 1 && Array.isArray(policy.appointments)
      && (policyMode === 'team' || policyMode === 'single')
      && typeof policy.teamRoot === 'string' && policy.teamRoot.length > 0
      && typeof teamRoot === 'string' && teamRoot.length > 0
      && teamRoot !== policy.teamRoot
      && typeof exec.agent?.id === 'string'
      && !policy.appointments.some(item => item?.instanceId === exec.agent.id)) {
      const entry = {
        seq: ++sequence,
        time: new Date().toISOString(),
        tool: exec.name,
        mode: policyMode,
        teamEnabled,
        runtimeName: runtimeName ?? null,
        instanceId: exec.agent.id,
        teamRoot,
        policyTeamRoot: policy.teamRoot,
        args: auditArguments(exec.name, exec.arguments),
        decision: 'passthrough',
        reason: 'unmatched-root',
        ...(teamStatusError === undefined ? {} : { teamStatusError }),
      };
      try {
        appendFileSync(config.auditPath, JSON.stringify(entry) + '\n');
      } catch (error) {
        return denial('[FSFT_AUDIT_UNAVAILABLE] 审计记录写入失败：'
          + (error instanceof Error ? error.message : String(error)), 'FSFT_AUDIT_UNAVAILABLE');
      }
      return undefined;
    }
    let decision;
    if (policyError !== undefined) {
      decision = {
        managed: true,
        allow: false,
        actor: { instanceId: exec.agent?.id, runtimeName },
        code: 'FSFT_POLICY_UNAVAILABLE',
        reason: '[FSFT_POLICY_UNAVAILABLE] 无法读取任命台账：' + policyError,
      };
    } else {
      let tasks = new Map();
      let tasksError;
      if (policyMode === 'team' && teamEnabled && exec.agent !== undefined) {
        try {
          tasks = new Map(agentTeams.listTasks(exec.agent).map(task => [task.id, {
            id: task.id,
            subject: task.subject,
            description: task.description,
            revision: task.revision,
            status: task.status,
            owner: task.ownerName,
            ownerId: task.ownerId,
            writeScopes: task.writeScopes,
            blockedBy: task.blockedBy,
          }]));
        } catch (error) {
          tasks = new Map();
          tasksError = error instanceof Error ? error.message : String(error);
        }
      }
      decision = authorize({
        registry,
        workspaceRoot: config.workspaceRoot,
        policy,
        teamRoot,
        runtimeName,
        instanceId: exec.agent?.id,
        tool: exec.name,
        args: exec.arguments,
        tasks,
        teamEnabled,
        tasksError,
      });
    }
    if (!decision.managed) return undefined;
    const entry = {
      seq: ++sequence,
      time: new Date().toISOString(),
      tool: exec.name,
      mode: decision.mode ?? policyMode,
      teamEnabled,
      runtimeName: runtimeName ?? null,
      instanceId: exec.agent?.id ?? null,
      args: auditArguments(exec.name, exec.arguments),
      decision: decision.allow ? 'allow' : 'deny',
      ...(teamStatusError === undefined ? {} : { teamStatusError }),
      ...(decision.allow ? {} : { code: decision.code, reason: decision.reason }),
      ...(decision.appointmentId === undefined ? {} : {
        appointmentId: decision.appointmentId,
        seat: decision.seat,
        role: decision.role,
        taskId: decision.taskId,
      }),
      ...(decision.targets === undefined ? {} : { targets: decision.targets }),
    };
    try {
      appendFileSync(config.auditPath, JSON.stringify(entry) + '\n');
    } catch (error) {
      return denial('[FSFT_AUDIT_UNAVAILABLE] 审计记录写入失败：'
        + (error instanceof Error ? error.message : String(error)), 'FSFT_AUDIT_UNAVAILABLE');
    }
    if (decision.allow) return undefined;
    return denial(decision.reason, decision.code);
  });
}
