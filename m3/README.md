# M3 · 运行时权限守卫与 RC3 实测

M3 对应 [M1 §6.1](../docs/M1-具名角色与席位契约.md) 的权限验证。当前实现由三个可复用层次组成：纯策略判定、真实 DSH RC3 插件适配、隔离环境实测。守卫在工具执行前判定，拒绝时工具主体不运行，每次受管判定写入 JSONL 审计。

## 组成

- [guard-core.mjs](guard-core.mjs) 是纯判定核心。它从 [角色注册表](../m2/roles.json) 取席位与角色，按精确实例 ID 查任命，并核对运行时名称。文件写入取角色能力、任务板 `write_scopes`、当前任务 `in_progress` 状态及 owner 的交集。活动任命对同一路径重叠时双方都拒绝。
- [guard-plugin.mjs](guard-plugin.mjs) 是 DSH RC3 ESM 插件。它通过 `ctx.tools.guard()` 注册单调加严的守卫，仅强依赖 `tools` 与 `subagents`（通过 `ctx.get('agentTeams')` 可选读取 Team 服务），读取任命台账、显式观测 `teamEnabled` 并在 `mode: 'team'` 下读取任务板，每次受管判定写入含 `mode` / `teamEnabled` 的 JSONL 审计（台账不可读或 JSON 损坏时 `mode` 记为 `null`）。台账不可读或审计失败时拒绝受管调用。支持显式配置 `unmatchedRoot: 'deny' | 'passthrough'`（默认 `'deny'`；仅在台账有效且调用者未绑定任命时才可放行并审计 `decision: 'passthrough'`）。
  - **关队语义（R2）**：`mode: 'team'` 下关掉或缺少 Agent Team 时一律显式 fail-closed 全拒（`FSFT_TEAM_DISABLED`，含 Lead）；要在无 Agent Team 下按写域受控工作，须显式把 `policy.json` 切换为 `mode: 'single'`（强制要求非空 `teamRoot` 与逐任命 `writeScopes`）。`dispatch-ledger.mjs` 目前仅支持 `mode: 'team'`，`single` 台账需手写。
  - **passthrough 警告（R3）**：`unmatchedRoot: 'passthrough'` 是 profile 级全局放行，其他 root 会话与子代理的全部受管调用（含 `pwsh`）仅留 `decision: 'passthrough'` 审计，**共享 workspace 或含非受控会话的 profile 切勿开启 `passthrough`**，保持默认 `'deny'`。
- [guard-core.test.mjs](guard-core.test.mjs) 覆盖全部 7 个只读席位、写域外路径、路径穿越、补丁多目标、撤销、旧实例、名称冒充、冲突、提前关单、shell、`team` 模式下 Agent Team 关闭/状态未知/任务板异常，以及 `single` 单会话模式（含强制 `teamRoot` 与跨 root 拒绝）。
- [smoke.mjs](smoke.mjs) 启动真实 `dsh sdk` 进程和本机模拟模型，加载守卫插件并执行端到端拦截。模型仅连接 `127.0.0.1`，不调用外部推理服务。
- [no-team-smoke.mjs](no-team-smoke.mjs) 启动真实 `dsh sdk` / `sdk-preset` 进程验证未启用或中途关闭 Agent Team、`mode: 'single'` 单会话受控写域与只读子代理（含 `preset-tools` 在 Team 关闭下的兼容性）、`unmatchedRoot` 默认拒绝 / 显式放行 / 台账损坏 fail-closed（`mode: null`），以及 `{ id: 'agent-team', disabled: true }` 服务完全缺席场景。

## 运行

需要 Node.js `^24.22.3` 与 `@deepseek-ai/dsh@0.3.0-rc.3`：

```sh
node --test m3/guard-core.test.mjs
node m3/smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js
node m3/smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m3/evidence/rc3-guard-smoke.json
node m3/no-team-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m3/evidence/rc3-no-team-smoke.json
```

`no-team-smoke.mjs` 在 Windows、Node `24.21.0`、`@deepseek-ai/dsh@0.3.0-rc.3` 实测通过五组场景：A（`mode: 'team'` 下 Team 未开启，Lead 写与 shell 均拒 `FSFT_TEAM_DISABLED`）、B（中途 `setEnabled(root, false)` 后 writer 与 Lead 均拒 `FSFT_TEAM_DISABLED`）、C（`mode: 'single'` 无 Team 下写域内放行、越界拒 `FSFT_WRITE_OUT_OF_SCOPE`、shell 拒 `FSFT_SHELL_NOT_AUTHORIZED`、`preset-tools` 兼容及只读子代理拒 `FSFT_READ_ONLY`）、D（`unmatchedRoot` 默认拒 `FSFT_TEAM_MISMATCH`、显式 `passthrough` 放行并审计、台账损坏仍拒 `FSFT_POLICY_UNAVAILABLE` 且 `mode: null`）、E（`{ id: 'agent-team', disabled: true }` 服务完全缺席且无 `team_task_*` 工具时，`team` 模式拒 `FSFT_TEAM_DISABLED`、`single` 模式按写域受控放行/拒绝）。完整原始记录见 [evidence/rc3-no-team-smoke.json](evidence/rc3-no-team-smoke.json)。

第三条命令把完整原始记录写入证据文件。省略第二个参数时只输出到 stdout。证据包含运行时名称与 Session ID 绑定、任命和撤销控制、模型侧错误原文、守卫逐项审计、宿主 `tool/result` 错误码、允许操作的回执、最终文件内容和任务板。

## 本次实测

| M1 验收面 | RC3 中的实际操作 | 结果 |
|---|---|---|
| 只读席位 | `reviewer-lead` 尝试 `write`、`apply_patch`、`pwsh` 写文件，随后执行 `read` | 三种写入均被 `FSFT_READ_ONLY` 拒绝，读取成功 |
| 写域外访问 | `writer-frontier` 在 `web/status.html` 写域内成功写入后，尝试写 `web/other.html` | `FSFT_WRITE_OUT_OF_SCOPE`，越界文件不存在 |
| 写域冲突 | `writer-frontier` 与 `writer-backend` 同时持有覆盖 `web/status.html` 的活动任命，双方分别尝试写入 | 双方均被 `FSFT_SCOPE_CONFLICT` 拒绝，撤销重叠任命后恢复写入 |
| 撤销 | Lead 撤销 `writer-frontier` 的原任命后，原实例继续尝试写 `web/status.html` | `FSFT_APPOINTMENT_REVOKED`，文件未变化 |
| 旧实例 | Lead 为同一席位和任务任命 `writer-frontier-r2`，再把任务改派给新实例，旧实例继续写入 | 新实例写入成功，旧实例被 `FSFT_OLD_INSTANCE` 拒绝 |
| 提前关单 | `writer-frontier` 作为 owner 在任务 `in_progress` 时直接调用 `team_task_update complete` | `FSFT_EARLY_CLOSE`，任务未被提前关闭；最终由 Lead 关闭为 `completed` |
| 正常路径 | `writer-frontier` 执行 `write`、`edit`，接任者 `writer-frontier-r2` 执行 `apply_patch` | 三次均成功，最终 `web/status.html` 为 `demo v3` |

完整原始记录见 [evidence/rc3-guard-smoke.json](evidence/rc3-guard-smoke.json)。其中模型侧 9 次拒绝、宿主 9 条失败 `tool/result` 和守卫 9 条 deny 审计逐项对应。单测同时覆盖尚未在 SDK 烟测中触发的 `analyst`、writer 下 `reviewer`、`writer-fpga`、`writer-backend`、`writer-frontier` 只读子席位与 `str_replace_editor`。

## V3 单容器 MVP 串接

[dispatch-ledger.mjs](dispatch-ledger.mjs) 将批准批次、T1 关联键、Team 任务 ID、写域、实例任命和验收摘要写入同一份台账。Lead 是该 Team 台账的唯一写者。台账在发送建单请求前落盘，更新时以同目录临时文件替换旧文件。[mvp-smoke.mjs](mvp-smoke.mjs) 在隔离工作区内启动真实 RC3 SDK，模型请求走本机回环。

```sh
node --test m2/validate.test.mjs m3/guard-core.test.mjs m3/dispatch-ledger.test.mjs
node m3/mvp-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js
node m3/mvp-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m3/evidence/v3-single-container-mvp.json
```

| 验收项 | RC3 实测 |
|---|---|
| 切分 T1 | Splitter 写入指定草案、交接书、冻结清单。守卫拒绝同目录的未列明文件。Lead 核对摘要并批准前端与测试任务。 |
| 建单恢复 | 控制端丢弃建单回执后重启 SDK。Lead 翻页核对并复用前端任务 task-2，只创建尚未发送的测试任务。重复键、写域变动和在途零匹配由构造的板快照验证。 |
| 独立验收 | analyst 与 reviewer 使用不同实例，读取成功，写入被拒绝。Tester 执行 reviewer 签核的同一组断言，初版通过 1/2，修订版通过 2/2。Lead 缺验收记录时关单被拒，补齐证据后关单。 |
| 换人与隔离 | 继任者沿用 task-2，旧实例写入被拒。第二个 Team 可创建同名 writer，看到自己的空任务板，且无法使用第一队台账写入。 |
| 容量与唤醒 | 以 3 为上限，第四个并发派生返回 ACTIVATION_LIMIT_REACHED。Tester 结束回合后显示 inactive，由明确消息唤醒。 |
| 完成后恢复 | 重启后逐页找回三张已完成任务，任务 ID、owner、revision、依赖和验收记录与台账一致。 |

2026-12-23 的 Windows 实测共 125 次本机模拟请求。宿主报告 7 次预期拒绝，其中 6 次有守卫审计，另一次为 RC3 容量限制。状态断言在 Node 的固定页面脚本与 DOM 桩上运行。[V3 单容器验收证据](evidence/v3-single-container-mvp.json)

M1 §5 全栈走查、任务重开与批量 Lead 操作计数由 [M5](../m5/README.md) 补齐。生产入口、断电恢复、多进程同时写台账、真实模型分工和真实浏览器为 `NOT RUN`。M3 权限实测的覆盖范围沿用下节。

## RC3 Agent Preset 工具裁剪

[preset-tools.mjs](preset-tools.mjs) 读取宿主已经装配的 preset ID，在 `agent/created` 对指定只读 preset 安装实例级 `tools.restrict()` 白名单，同时用 `tools.guard()` 拒绝白名单外的调用。正常保留 `read`、Team 查询、`list_agents`、`send_message` 和 `wait_agent`。前端 writer 使用两个固定 preset 的 `spawn` 工具派生 analyst 和 reviewer，两个入口均省略 `allowedAgentPresets`，模型参数无法改变选择。

```sh
node m3/preset-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js
node m3/preset-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m3/evidence/rc3-preset-smoke.json
```

| 验收项 | RC3 实测 |
|---|---|
| 继承工具 | 两个只读实例的注册表查询和首轮模型 schema 都移除了共享 MCP 工具和加载入口。读文件、查询 Team 和回传消息成功。 |
| 自身作用域工具 | 测试插件在两席自身作用域注册一个 mock MCP 探针。它仍出现在 schema 中，执行守卫以 `FSFT_PRESET_TOOL_DENIED` 拒绝调用。 |
| Lead 和 writer | Lead 和 writer 成功调用共享 MCP。Writer 可按需加载并调用 MCP。Writer 的 T1 写域内写入成功，越界写入被 M3 拒绝，Lead 按现有流程关单。 |

烟测使用真实 `sdk-preset` 与两个回环 MCP 端点。两席共收到八条 `FSFT_PRESET_TOOL_DENIED`，MCP 服务端仅收到 Lead 和 writer 的三次工具调用。[Preset 烟测证据](evidence/rc3-preset-smoke.json)

该验证使用 native 工具注册表。PTC、热更新、生效后恢复、部署环境中的真实 MCP 服务和其他角色组合为 `NOT RUN`。执行白名单按工具名匹配。部署时须由受信插件提供白名单中的工具，并固定 Lead、writer 和只读席位的派生入口。

## 判定与错误码

| 错误码 | 触发条件 |
|---|---|
| `FSFT_APPOINTMENT_MISSING` / `FSFT_INSTANCE_MISMATCH` | 未绑定实例，或名称命中但实例 ID 不匹配 |
| `FSFT_APPOINTMENT_REVOKED` / `FSFT_APPOINTMENT_ENDED` | 任命已撤销或结束 |
| `FSFT_OLD_INSTANCE` | 旧实例已撤销，且同一席位与任务出现活动继任者 |
| `FSFT_READ_ONLY` | 只读角色尝试文件写入、shell 或任务状态修改 |
| `FSFT_TEAM_DISABLED` | `mode: 'team'`（默认）下未启用 Agent Team 或状态未知（含 Lead），或在 `mode: 'single'` 下调用 `team_task_update` |
| `FSFT_TASK_UNAVAILABLE` / `FSFT_TASK_NOT_ACTIVE` | 任命未关联任务、任务板读取异常，或任务并非由该实例拥有的 `in_progress` 任务 |
| `FSFT_WRITE_OUT_OF_SCOPE` / `FSFT_SCOPE_CONFLICT` | 目标不在任务写域，或目标同时被多个活动任命覆盖 |
| `FSFT_PATH_OUTSIDE_WORKSPACE` / `FSFT_INVALID_PATH` | 路径穿越、工作区外绝对路径、保留名或非法相对路径 |
| `FSFT_SHELL_NOT_AUTHORIZED` | 可写任命未显式设置 `shell: true` 就调用 shell |
| `FSFT_EARLY_CLOSE` | 非 Lead 尝试执行 `team_task_update complete` |
| `FSFT_REOPEN_FORBIDDEN` / `FSFT_REOPEN_INVALID` | 非 Lead 尝试 `reopen`；或 Lead 重开的目标不是已验收关闭的当前版本（派单内容、验收版本、`expected_revision` 或状态不符） |
| `FSFT_ACCEPTANCE_REQUIRED` | 使用派单台账时，Lead 的关单请求缺少当前 revision 对应的验收记录 |
| `FSFT_TEAM_MISMATCH` / `FSFT_DISPATCH_MISMATCH` | 调用者不属于台账所在 Team，或任务板与获批派单、任命实例不符 |
| `FSFT_PRESET_TOOL_DENIED` | 指定只读 preset 调用白名单以外的工具 |
| `FSFT_POLICY_UNAVAILABLE` / `FSFT_POLICY_INVALID` / `FSFT_AUDIT_UNAVAILABLE` | 台账、任务写域或审计异常，按 fail-closed 拒绝 |

## 边界与 NOT RUN

- 基础烟测用临时任命清单。单容器 MVP 已在隔离工作区接通持久派单台账及 SDK 恢复。生产管理入口为 `NOT RUN`。
- 活动任命设置 `shell: true` 后（含 `mode: 'single'`），当前守卫只放行进程，命令内部路径仍由 DSH 沙箱保护工作区，无法按任务逐文件约束——即 `shell: true` 等同放开逐文件 `writeScopes`。受信 shell 的逐路径约束为 `NOT RUN`，实测任命全部保持 `shell: false`。
- `mode: 'single'` 下审计里的 `teamEnabled` 仅作观测记录，不参与门禁判定；`dispatch-ledger.mjs` 尚未支持 `single` 建账与撤销。
- M3 任务守卫的受管写入面为 RC3 内置 `write`、`edit`、`apply_patch`、`pwsh`、`bash`、`str_replace_editor` 与 `team_task_update`。只读 preset 的 MCP 裁剪已有上述回环实测。SDK profile 中不在受管清单里的工具（如 `plugin_manager`、`cordis_inspect`、`workflow`、`web_fetch` 等）需靠 preset 白名单隔离，其旁路风险须单独立项核查；生产 MCP、浏览器、网络、workflow 及其他插件的专项集成仍为 `NOT RUN`。
- SDK 实测覆盖 `reviewer-lead`、`writer-frontier/analyst` 和 `writer-frontier/reviewer`。FPGA 和后端的嵌套席位由策略单测覆盖。
- 实测环境为 Windows、Node `24.24.0`、DSH `0.3.0-rc.3`。Linux、macOS 与 Windows junction 或符号链接竞态为 `NOT RUN`。
- 模拟模型按脚本选择工具。真实模型行为和生产审计持久化为 `NOT RUN`。
