# M3 · 运行时权限守卫与 RC3 实测

M3 对应 [M1 §6.1](../docs/M1-具名角色与席位契约.md) 的权限验证。当前实现由三个可复用层次组成：纯策略判定、真实 DSH RC3 插件适配、隔离环境实测。守卫在工具执行前判定，拒绝时工具主体不运行，每次受管判定写入 JSONL 审计。

## 组成

- [guard-core.mjs](guard-core.mjs) 是纯判定核心。它从 [角色注册表](../m2/roles.json) 取席位与角色，按精确实例 ID 查任命，并核对运行时名称。文件写入取角色能力、任务板 `write_scopes`、当前任务 `in_progress` 状态及 owner 的交集。活动任命对同一路径重叠时双方都拒绝。
- [guard-plugin.mjs](guard-plugin.mjs) 是 DSH RC3 ESM 插件。它通过 `ctx.tools.guard()` 注册单调加严的守卫，读取任命台账和 Team 任务板，写审计记录。台账不可读或审计失败时拒绝受管调用。
- [guard-core.test.mjs](guard-core.test.mjs) 覆盖全部 7 个只读席位、写域外路径、路径穿越、补丁多目标、撤销、旧实例、名称冒充、冲突、提前关单和 shell。
- [smoke.mjs](smoke.mjs) 启动真实 `dsh sdk` 进程和本机模拟模型，加载守卫插件并执行端到端拦截。模型仅连接 `127.0.0.1`，不调用外部推理服务。

## 运行

需要 Node.js `^24.22.3` 与 `@deepseek-ai/dsh@0.3.0-rc.3`：

```sh
node --test m3/guard-core.test.mjs
node m3/smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js
node m3/smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m3/evidence/rc3-guard-smoke.json
```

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

## 判定与错误码

| 错误码 | 触发条件 |
|---|---|
| `FSFT_APPOINTMENT_MISSING` / `FSFT_INSTANCE_MISMATCH` | 未绑定实例，或名称命中但实例 ID 不匹配 |
| `FSFT_APPOINTMENT_REVOKED` / `FSFT_APPOINTMENT_ENDED` | 任命已撤销或结束 |
| `FSFT_OLD_INSTANCE` | 旧实例已撤销，且同一席位与任务出现活动继任者 |
| `FSFT_READ_ONLY` | 只读角色尝试文件写入、shell 或任务状态修改 |
| `FSFT_TASK_UNAVAILABLE` / `FSFT_TASK_NOT_ACTIVE` | 任命未关联任务，或任务并非由该实例拥有的 `in_progress` 任务 |
| `FSFT_WRITE_OUT_OF_SCOPE` / `FSFT_SCOPE_CONFLICT` | 目标不在任务写域，或目标同时被多个活动任命覆盖 |
| `FSFT_PATH_OUTSIDE_WORKSPACE` / `FSFT_INVALID_PATH` | 路径穿越、工作区外绝对路径、保留名或非法相对路径 |
| `FSFT_SHELL_NOT_AUTHORIZED` | 可写任命未显式设置 `shell: true` 就调用 shell |
| `FSFT_EARLY_CLOSE` | 非 Lead 尝试执行 `team_task_update complete` |
| `FSFT_POLICY_UNAVAILABLE` / `FSFT_POLICY_INVALID` / `FSFT_AUDIT_UNAVAILABLE` | 台账、任务写域或审计异常，按 fail-closed 拒绝 |

## 边界与 NOT RUN

- 任命台账由实测驱动写入临时 JSON 文件，守卫每次调用重新读取，以证明真实拦截。与 M2 派单台账、持久化恢复及生产管理入口的整合为 `NOT RUN`。
- 活动任命设置 `shell: true` 后，当前守卫只放行进程，命令内部路径仍由 DSH 沙箱保护工作区，无法按任务逐文件约束。受信 shell 的逐路径约束为 `NOT RUN`，实测任命全部保持 `shell: false`。
- 受管写入面为 RC3 内置 `write`、`edit`、`apply_patch`、`pwsh`、`bash`、`str_replace_editor` 与 `team_task_update complete`。MCP、浏览器、网络、workflow 及后续插件注册的新写工具为 `NOT RUN`。
- SDK 实测使用 `reviewer-lead` 验证只读拦截。嵌套 `writer-*/analyst`、`writer-*/reviewer` 的实时 SDK 拦截为 `NOT RUN`，策略单测覆盖其全部席位，M2.2 已覆盖嵌套具名寻址。
- 实测环境为 Windows、Node `24.24.0`、DSH `0.3.0-rc.3`。Linux、macOS 与 Windows junction 或符号链接竞态为 `NOT RUN`。
- 模拟模型按脚本选择工具，请求数只作为离线执行证据。真实模型行为、生产审计持久化和跨进程台账恢复为 `NOT RUN`。
