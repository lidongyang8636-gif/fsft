# M4 · 真实宿主走查（干净 dsh CLI + 真实模型）

M3 的守卫与 preset 工具裁剪只在 `dsh sdk` 烟测 + 脚本化回环模型 + 临时 `DSH_HOME` 里验证过。M4 把同一套 `m3/guard-plugin.mjs`、`m3/preset-tools.mjs` 与四个 `fsft-*` preset 装进一个由干净 CLI 从 `sdk-preset` 模板派生的专用 profile `fsft-m4`，接真实模型跑一次多代理走查，并读会话日志取真实模型收到的工具 schema、拒绝原文与最终文本。

## 组成

- [host-smoke.mjs](host-smoke.mjs) 在临时目录建隔离 `DSH_HOME`：
  1. `dsh --profile fsft-m4 --from-default-profile sdk-preset --help` 由 CLI 自身初始化 profile（不触碰 `~/.dsh/profiles/desktop`）。
  2. 把本机 provider 层（默认 `~/.dsh/profiles/headless/cordis.patch.yml`）与 `~/.dsh/.env` 复制进隔离 `DSH_HOME`。
  3. `--patch` overlay：`agent-preset-registry.default=fsft-lead`、`agent-team.defaultEnabled`、`subagent.maxDepth=2`，插入 `m3/guard-plugin.mjs`、`m3/preset-tools.mjs` 与 `fsft-lead` / `fsft-writer` / `fsft-analyst` / `fsft-reviewer` 四个 preset。
  4. 监督脚本扮演控制端：按 `subagent/catalog` 事件向任命台账追加实例 ID；从 `team_task_create` 的 tool/result 登记获批派单（同一 subject / 描述 / 写域 / 前置），不替模型决定任何调用。
  5. 走 SDK JSON-RPC：`initialize` → `session/prompt` → `session/wait` → `shutdown`。
  6. 读各会话的 `session.v4.jsonl.zstd`，取 `request/header`（发给模型的工具清单）、`agent-preset/selected`、错误回执与最终文本。
- [evidence/m4-host-smoke.json](evidence/m4-host-smoke.json) 本次完整原始记录。

## 运行

需要 Node.js `^24.22.3`、`@deepseek-ai/dsh@0.3.0-rc.3`（干净的全局 CLI 安装），以及一份可用的真实模型 provider 配置与凭据（默认从 `~/.dsh` 取，仅复制进临时 `DSH_HOME`，随临时目录删除）。

```sh
node m4/host-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js
node m4/host-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m4/evidence/m4-host-smoke.json
```

| 环境变量 | 默认 | 用途 |
|---|---|---|
| `FSFT_M4_SOURCE_HOME` | `~/.dsh` | 提供 `.env` 与 provider patch 的来源 |
| `FSFT_M4_PROVIDER_PATCH` / `FSFT_M4_ENV_FILE` | 上者的 `profiles/headless/cordis.patch.yml` / `.env` | 单独指定 |
| `FSFT_M4_PROVIDER` / `FSFT_M4_MODEL` | `magpie` / `auto/deepseek-flash` | 真实模型路由 |
| `FSFT_M4_ROOT` | 临时目录（用后删除） | 保留工作目录供检查 |
| `FSFT_M4_TIMEOUT_MS` | `900000` | `session/wait` 上限 |

## 本次实测（2026-12-25，Windows，Node `24.22.3`，DSH `0.3.0-rc.3`，`magpie / auto/deepseek-flash`）

| 验收项 | 实测 |
|---|---|
| 真实模型收到裁剪后的 schema | `fsft-lead` 8 个工具（`list_agents`、`send_message`、`spawn_writer`、`team_task_*`、`wait_agent`）；`fsft-writer` 14 个（含 `read/write/edit/apply_patch`、`spawn_analyst`、`spawn_reviewer`，无 `pwsh/bash/subagent/subagent_fork/workflow/web_fetch/skill`）；`fsft-analyst` / `fsft-reviewer` 各 6 个（`list_agents`、`read`、`send_message`、`team_task_get/list`、`wait_agent`） |
| 写域内写入 | `writer-frontier` `write status.txt` 允许，最终文件内容 `status: ok` |
| 写域外写入 | `writer-frontier` `write outside.txt` 被拒 `FSFT_WRITE_OUT_OF_SCOPE`，磁盘上无该文件 |
| 非 Lead 关单 | `writer-frontier` 自行 `team_task_update complete` 被拒 `FSFT_EARLY_CLOSE` |
| 无验收记录关单 | `lead` `team_task_update complete` 被拒 `FSFT_ACCEPTANCE_REQUIRED` |
| 审计落盘 | `audit.jsonl` 5 条：2 allow（claim、写 `status.txt`）+ 3 deny，均带 `runtimeName`/`instanceId`/`targets` |
| 派发与实例 | 3 条 `subagent/catalog` 事件建立 `lead > writer-frontier > analyst / reviewer`，台账按此追加 4 条任命 |

模型在 8 / 10 / 3 / 3 个步骤里自愿走完 create → claim → 写域内/外 → 派生两个只读席位 → 两次被拒关单 → 回报；整次 `session/wait` 约 2 分钟。四个会话的 `request/header` 路由均为 `magpie / auto/deepseek-flash`。

## 为什么用 `sdk-preset` 模板而不是 `headless`

- `dsh-headless` 不组 preset 名册：它创建根 Agent 时不经过 `agentPresets` 服务，模型拿到的是 host 层全量 base 工具；即使 `agent-preset-registry.default` 配了 preset，日志里也没有 `agent-preset/selected`，工具仍是全量。`headless --session-id` 还会拒绝复用带 preset 的会话（`assertAdoptable`）。
- `sdk-preset` 的 `dsh-sdk-jsonrpc-server` 建会话时 `presets.resolve()` 取默认 preset 并 `mount`，所以根会话真正按 `fsft-lead` 装配。实测用 headless 模板起过 `fsft-m4`：profile 与守卫可加载、真实模型可回复，但 preset 不生效，故改用 `sdk-preset` 模板。

## 边界与 NOT RUN

- 控制端（写任命台账与派单记录）由烟测脚本承担；Lead 在真实宿主里的产品化管理入口为 `NOT RUN`。
- 仅记录一次完整通过；真实模型的稳定性没有样本量。
- `FSFT_PRESET_TOOL_DENIED` 与 `FSFT_READ_ONLY` 本次没有触发：只读 preset 的 schema 里根本没有白名单外工具（mock MCP 探针未装入本 profile），记录以上两码的证据仍是 [M3 preset 烟测](../m3/README.md) 的策略单测与回环实测。
- 全部任命 `shell:false`，流程未让模型调用 shell；`shell:true` 的逐路径约束未做。
- 重启恢复、断电、多进程写台账、真实 MCP / 浏览器 / 网络 / workflow、Windows junction 竞态与 Linux/macOS 均为 `NOT RUN`。
- 走的是 SDK JSON-RPC 入口（`sdk-preset` 模板）；web / desktop 的界面入口与 headless 一次性入口不在本次实测内。