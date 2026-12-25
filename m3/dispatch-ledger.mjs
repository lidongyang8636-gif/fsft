import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import registry from '../m2/roles.json' with { type: 'json' };
import { validate } from '../m2/validate.mjs';

export function sameDispatch(row, task) {
  const request = row?.request;
  return Boolean(request && task && task.subject === request.subject
    && task.description === request.description
    && isDeepStrictEqual(task.writeScopes, request.write_scopes)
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
      }] }) + '\n', { flag: 'wx', flush: true });
    },
    read,
    approve(plan, approval, t1Pointer) {
      const checked = validate(plan, repo);
      if (checked.teamRoot !== teamRoot) throw new Error('草案的 Team 根不匹配');
      return change(state => {
        for (const task of checked.tasks) {
          if (state.dispatches.some(row => row.id === task.id)) throw new Error('已批准任务：' + task.id);
          const split = task.role === 'splitter' ? undefined : entry(state, 'split');
          if (split && (split.taskId !== task.key[1] || !split.acceptance)) {
            throw new Error('执行草案须引用已验收的切分任务');
          }
          state.dispatches.push({ ...task, approval, t1Pointer, taskId: null, sent: false });
        }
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
        if (row.role !== 'splitter') dependencyIds.unshift(entry(state, 'split').taskId);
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
          || row.acceptance || !evidence) throw new Error('关单证据无法与派单对账：' + id);
        row.acceptance = { revision: task.revision, evidence };
      });
    },
  };
}
