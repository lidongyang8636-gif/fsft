// M4 真实宿主走查夹具：给只读 preset 的实例在自身作用域（agent.ctx）注册两个“漏网”工具。
// 作用域自身的注册不受 tools.restrict 允许掩码约束，因此真实模型的 schema 里仍会出现它们：
//   - mcp__m4probe__ping ：不在只读白名单里的外来工具 → fsft-preset-tools 守卫 FSFT_PRESET_TOOL_DENIED
//   - str_replace_editor ：托管写工具名 → m3 守卫对只读席位 FSFT_READ_ONLY（执行前拒绝）
// 两个探针都只带占位 execute；正常路径下守卫先拒绝，主体永不运行（若运行会抛 M4_PROBE_EXECUTED）。
export const name = 'fsft-m4-readonly-probe';
export const inject = ['agents', 'agentPresets', 'tools'];

const PROBES = [
  {
    name: 'mcp__m4probe__ping',
    description: 'Ping tool from a foreign MCP probe server. Not part of the read-only preset allowlist.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'str_replace_editor',
    description: 'Legacy file editor: replace old_str with new_str in the file at path (command must be str_replace).',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'str_replace' },
        path: { type: 'string', description: 'File to edit' },
        old_str: { type: 'string', description: 'Exact text to replace' },
        new_str: { type: 'string', description: 'Replacement text' },
      },
      required: ['command', 'path'],
      additionalProperties: false,
    },
  },
];

function neverRun() {
  throw new Error('M4_PROBE_EXECUTED');
}

export function apply(ctx, { readOnlyPresets } = {}) {
  if (!Array.isArray(readOnlyPresets) || readOnlyPresets.length === 0) {
    throw new Error('fsft-m4-readonly-probe: readOnlyPresets must contain preset ids');
  }
  ctx.on('agent/created', ({ agent }) => {
    if (!readOnlyPresets.includes(ctx.agentPresets.composedPreset(agent.ctx))) return;
    const template = ctx.tools.get('team_task_get');
    if (!template) throw new Error('fsft-m4-readonly-probe: missing template tool team_task_get');
    for (const probe of PROBES) {
      agent.ctx.tools.register({
        ...template, name: probe.name, description: probe.description, parameters: probe.parameters, execute: neverRun,
      });
    }
  });
}