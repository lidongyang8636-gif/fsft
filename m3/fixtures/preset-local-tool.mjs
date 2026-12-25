import { appendFileSync } from 'node:fs';

export const name = 'fsft-preset-local-tool-fixture';
export const inject = ['agents', 'agentPresets', 'tools'];

// Reuse a real mock-MCP definition in the agent's own scope to exercise the
// registry exemption for local tools without giving the model a loader.
export function apply(ctx, { readOnlyPresets, observationsPath }) {
  ctx.on('agent/created', ({ agent }) => {
    const preset = ctx.agentPresets.composedPreset(agent.ctx);
    const observation = { instanceId: agent.id, preset };
    if (readOnlyPresets.includes(preset)) {
      addOwnedProbe(ctx, agent, observation);
    }
    appendFileSync(observationsPath, JSON.stringify(observation) + '\n');
  });
}

function addOwnedProbe(ctx, agent, observation) {
  const tool = ctx.tools.get('mcp__eager__ping');
  if (!tool) throw new Error('Missing fixture MCP tool');
  observation.filtered = ['mcp__eager__ping', 'mcp__lazy__load_tools']
    .filter(name => ctx.tools.get(name, agent) === undefined);
  agent.ctx.tools.register({ ...tool, name: 'mcp__eager__local_probe' });
}

