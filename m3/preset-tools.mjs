export const name = 'fsft-preset-tools';
export const inject = ['agents', 'agentPresets', 'tools'];

const readOnlyTools = ['read', 'team_task_get', 'team_task_list', 'list_agents', 'send_message', 'wait_agent'];
const permitted = new Set(readOnlyTools);

export function apply(ctx, { readOnlyPresets } = {}) {
  if (!Array.isArray(readOnlyPresets) || readOnlyPresets.length === 0
    || readOnlyPresets.some(id => typeof id !== 'string' || id.length === 0)) {
    throw new Error('fsft-preset-tools: readOnlyPresets must contain preset ids');
  }
  const restricted = new Set(readOnlyPresets);
  const isReadOnly = agent => agent !== undefined && restricted.has(ctx.agentPresets.composedPreset(agent.ctx));

  ctx.on('agent/created', ({ agent }) => {
    if (isReadOnly(agent)) agent.ctx.tools.restrict({ allow: readOnlyTools });
  });

  ctx.tools.guard(exec => {
    if (!isReadOnly(exec.agent) || permitted.has(exec.name)) return undefined;
    return {
      reason: '[FSFT_PRESET_TOOL_DENIED] Tool outside the read-only preset allowlist: ' + exec.name,
      info: { name: 'FsftPresetToolError', code: 'FSFT_PRESET_TOOL_DENIED' },
    };
  });
}
