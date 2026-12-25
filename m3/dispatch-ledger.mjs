import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import registry from '../m2/roles.json' with { type: 'json' };
import { validate } from '../m2/validate.mjs';

export function sameDispatch(row, task) {
  const request = row?.request;
  return Boolean(request && task && task.subject === request.subject
    && task.description === request.description
    && isDeepStrictEqual(task.writeScopes, row.scopes ?? request.write_scopes)
    && isDeepStrictEqual(task.blockedBy, request.blocked_by));
}

function creationKey(description) {
  try {
    return JSON.stringify(JSON.parse(description.split('\n')[0]));
  } catch {
    return undefined;
  }
}

// The Lead controller is the single writer for this Team's ledger.
export function dispatchLedger(path, teamRoot, repo) {
  function read() {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (state.version !== 1 || state.teamRoot !== teamRoot
      || !Array.isArray(state.dispatches) || !Array.isArray(state.appointments)) {
      throw new Error('任命台账格式或 Team 根不匹配');
    }
    return state;
  }

  function change(update) {
    const state = read();
    const result = update(state);
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', flush: true });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return result;
  }

  function entry(state, id) {
    const row = state.dispatches.find(item => item.id === id);
    if (!row) throw new Error('派单未获批：' + id);
    return row;
  }

  return {
    init() {
      writeFileSync(path, JSON.stringify({ version: 1, teamRoot, dispatches: [], appointments: [{
        id: 'lead', instanceId: teamRoot, runtimeName: 'lead', seat: 'lead', status: 'active', taskId: null,
      }], approvals: [], rulings: [] }) + '\n', { flag: 'wx', flush: true });
    },
    read,
    approve(plan, approval, t1Pointer) {
      return change(state => {
        const checked = validate(plan, repo, state.dispatches.map(row => row.id));
        if (checked.teamRoot !== teamRoot) throw new Error('草案的 Team 根不匹配');
        state.approvals ??= [];
        const approved = [];
        for (const task of checked.tasks) {
          const existing = state.dispatches.find(row => row.id === task.id);
          if (existing) {
            // 同一任务的后续轮次（第二轮切分、返修）：保留原始关联键与任务 ID，只推进执行轮次、写域与 T1。
            if (!(Number.isInteger(task.round) && task.round > existing.round)
              || existing.role !== task.role || JSON.stringify(existing.key) !== JSON.stringify(task.key)) {
              throw new Error('已批准任务：' + task.id);
            }
            existing.rounds = [...(existing.rounds ?? [{ round: existing.round, approval: existing.approval,
              t1Pointer: existing.t1Pointer, writes: existing.writes }]),
              { round: task.round, approval, t1Pointer, writes: task.writes }];
            existing.round = task.round;
            existing.approval = approval;
            existing.t1Pointer = t1Pointer;
            existing.writes = task.writes;
            existing.scopes = task.writes;
            approved.push({ id: task.id, round: task.round });
            continue;
          }
          const split = task.role === 'splitter' ? undefined : entry(state, 'split');
          if (split && split.taskId !== task.key[1]) throw new Error('执行草案须引用本队切分任务');
          state.dispatches.push({ ...task, approval, t1Pointer, taskId: null, sent: false });
          approved.push({ id: task.id, round: task.round });
        }
        state.approvals.push({ id: approval, tasks: approved, at: new Date().toISOString() });
        return checked;
      });
    },
    prepare(id) {
      return change(state => {
        const row = entry(state, id);
        if (row.sent || row.taskId !== null) throw new Error('建单已登记，须先恢复对账：' + id);
        const dependencyIds = row.dependsOn.map(dep => {
          const upstream = entry(state, dep);
          if (!upstream.taskId) throw new Error('前置任务尚未建单：' + dep);
          return upstream.taskId;
        });
        // 切分任务验收关闭后建的任务沿用它作前置；分批批准时（切分仍 in_progress）不设该依赖。
        if (row.role !== 'splitter' && entry(state, 'split').acceptance) {
          dependencyIds.unshift(entry(state, 'split').taskId);
        }
        row.request = {
          subject: 'FSFT ' + row.id,
          description: JSON.stringify(row.key) + '\n' + row.t1Pointer,
          write_scopes: row.writes,
          blocked_by: dependencyIds,
        };
        row.sent = true;
        return row.request;
      });
    },
    recover(id, board) {
      return change(state => {
        const row = entry(state, id);
        const key = JSON.stringify(row.key);
        const matches = board.filter(task => creationKey(task.description) === key);
        if (matches.length === 0 && row.taskId === null) {
          return { status: row.sent ? 'unknown' : 'unsent', candidates: [] };
        }
        const task = matches[0];
        const previousOwner = task && state.appointments.find(appointment =>
          appointment.taskId === task.id && appointment.runtimeName === task.owner);
        if (matches.length !== 1 || (row.taskId !== null && task.id !== row.taskId)
          || !sameDispatch(row, task) || (task.owner !== undefined && !previousOwner)) {
          return { status: 'blocked', candidates: matches.map(item => item.id) };
        }
        row.taskId = task.id;
        return { status: 'matched', task };
      });
    },
    appoint(seat, runtimeName, instanceId, task) {
      return change(state => {
        if (!instanceId || state.appointments.some(item => item.instanceId === instanceId
          || (item.runtimeName === runtimeName && item.status === 'active'))) {
          throw new Error('实例无效或已任命：' + runtimeName);
        }
        const role = registry.roles[registry.seats[seat]];
        const row = task && state.dispatches.find(item => item.taskId === task.id);
        if (!role || (role.writes.length > 0 && (!row || row.seat !== seat || !sameDispatch(row, task)
          || !['pending', 'in_progress'].includes(task.status)
          || state.appointments.some(item => item.taskId === task.id && item.status === 'active')))) {
          throw new Error('席位或任务与获批派单冲突：' + seat);
        }
        state.appointments.push({ id: 'apt-' + state.appointments.length, seat, runtimeName, instanceId,
          taskId: row?.taskId ?? null, status: 'active', shell: false });
      });
    },
    end(instanceId, status) {
      return change(state => {
        const appointment = state.appointments.find(item => item.instanceId === instanceId);
        if (appointment?.status !== 'active' || !['revoked', 'ended'].includes(status)) {
          throw new Error('无法结束任命：' + instanceId);
        }
        appointment.status = status;
      });
    },
    accept(id, task, evidence) {
      return change(state => {
        const row = entry(state, id);
        if (row.taskId !== task.id || !sameDispatch(row, task) || task.status !== 'in_progress'
          || !state.appointments.some(item => item.taskId === task.id && item.runtimeName === task.owner)
          || !evidence) throw new Error('关单证据无法与派单对账：' + id);
        const reopened = row.reopenings?.at(-1);
        if (row.acceptance && !(reopened && reopened.fromRevision === row.acceptance.revision
          && reopened.fromRound < row.round)) {
          throw new Error('关单证据无法与派单对账：' + id);
        }
        const accepted = { round: row.round, revision: task.revision, evidence };
        row.acceptances = [...(row.acceptances ?? (row.acceptance
          ? [{ round: row.acceptance.round ?? row.acceptance.revision, ...row.acceptance }] : [])), accepted];
        row.acceptance = accepted;
      });
    },
    reopen(id, task, reason) {
      return change(state => {
        const row = entry(state, id);
        if (row.taskId !== task.id || !sameDispatch(row, task) || task.status !== 'completed'
          || !row.acceptance || row.acceptance.revision + 1 !== task.revision || !reason) {
          throw new Error('重开须针对已验收关闭的派单：' + id);
        }
        row.reopenings = [...(row.reopenings ?? []), { round: row.round + 1, fromRound: row.round,
          fromRevision: row.acceptance.revision, closedRevision: task.revision, reason,
          at: new Date().toISOString() }];
        return { id, round: row.round + 1 };
      });
    },
    rule(topic, decision) {
      return change(state => {
        if (typeof topic !== 'string' || !topic || typeof decision !== 'string' || !decision) {
          throw new Error('裁决须有主题与结论');
        }
        state.rulings ??= [];
        state.rulings.push({ topic, decision, at: new Date().toISOString() });
        return state.rulings.length;
      });
    },
    counts() {
      const state = read();
      const approvals = state.approvals ?? [];
      return {
        batchApprovals: approvals.length,
        extraRulings: (state.rulings ?? []).length,
        t1Sends: approvals.reduce((sum, item) => sum + item.tasks.length, 0),
      };
    },
  };
}
