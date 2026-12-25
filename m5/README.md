# M5 · V3 收口（补齐 M2 完整冻结的三项欠账）

[m3/README.md](../m3/README.md) 的 V3 MVP 一节曾注明：**M2 完整冻结仍需补 §5 全栈走查、任务重开及批量 Lead 操作计数**。M5 只补这三项，不新增运行面，也不启动 V4。M4 走查留下的缺口（控制端产品化、`shell:true` 逐路径、重启/多进程/junction、真实 MCP/浏览器/网络/workflow、UI 入口、Linux/macOS）保持不变，先搁置。

## 组成

- **台账与守卫补齐**（改在已有文件里）：
  - [m3/guard-core.mjs](../m3/guard-core.mjs)：`team_task_update` 的新规则——非 Lead 执行 `reopen` 拒绝 `FSFT_REOPEN_FORBIDDEN`；Lead 的 `reopen` 必须针对已验收关闭的当前版本（派单内容一致、验收记录的 revision + 1 等于当前 revision、`expected_revision` 一致、任务 `completed`），否则 `FSFT_REOPEN_INVALID`。
  - [m3/dispatch-ledger.mjs](../m3/dispatch-ledger.mjs)：`approve` 支持分批批准（切分任务仍 `in_progress` 即可批准执行单）和同一派单的后续轮次批准（`round` 递增，保留关联键，写域按新 T1 更新，旧轮次记入 `rounds[]`）；`prepare` 只在切分任务已验收时才把它挂为前置（分批批准时先建的单不带切分 blocker）；`accept` 支持重开后的下一轮验收（`acceptances[]`）；新增 `reopen`（记 `reopenings[]`）、`rule`（记 `rulings[]`）、`counts`（`batchApprovals` / `extraRulings` / `t1Sends`）。
  - [m2/validate.mjs](../m2/validate.mjs)：`validate(plan, root, approved)` 增加可选第三参数——本队台账中已获批的派单编号。分批批准时后一批草案可把早先批次的任务（如 D 依赖 A、B、C）列为前置；批准入口传入台账已有派单编号，纯离线校验不传则行为不变。
- [lead-counts.mjs](lead-counts.mjs)：同一批 20 个只读共用样本的常规任务，在「规则已指定维护者」与「需额外裁决」两种情形下统计 Lead 的批次批准次数、额外裁决次数与 T1 发送次数（§6.1）。
- [fullstack-smoke.mjs](fullstack-smoke.mjs)：用真实 RC3 SDK + 回环脚本模型 + `m3/guard-plugin.mjs` + `dispatchLedger`，在单个 Team（`fsft-v3-fullstack`）里重放 M1 §5 的跨端改动全流程，末尾重启新进程做恢复核对。
- 证据：[evidence/lead-operation-counts.json](evidence/lead-operation-counts.json)、[evidence/fullstack-smoke.json](evidence/fullstack-smoke.json)。

## 运行

```sh
node --test m2/validate.test.mjs m3/guard-core.test.mjs m3/dispatch-ledger.test.mjs
node m5/lead-counts.mjs m5/evidence/lead-operation-counts.json
node m5/fullstack-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js m5/evidence/fullstack-smoke.json
```

全栈走查需要 `@deepseek-ai/dsh@0.3.0-rc.3`；模型只连本机回环地址，不调用外部推理服务。

## 批量 Lead 操作计数（2026-12-25，Windows，Node `24.22.3`）

| 指标 | 定义（台账口径） | 甲：规则已指定维护者 | 乙：需额外裁决 |
|---|---|---|---|
| `batchApprovals` | `approvals` 条数：每次批准（含切分单）记 1 次 | 2（切分 1 + 执行批次 1） | 3（切分 2 + 执行批次 1） |
| `extraRulings` | `rulings` 条数：批次之外的单独裁决 | 0 | 1（样本归属） |
| `t1Sends` | 获批 T1 条数（切分、执行单、返修新轮各计 1） | 22（切分 2 + 20 常规） | 23（切分 3 + 20 常规） |
| 一次批准的规模 | `approvals[].tasks.length` | `[1, 21]` | `[1, 1, 21]` |

甲的情形来自 M1 §6「20 个常规任务只读同一份已指定维护者的样本」：Splitter 引用归属规则排好顺序，Lead 每批只批准一次，裁决为零。

## §5 全栈走查（2026-12-25，Windows，Node `24.22.3`，DSH `0.3.0-rc.3`，回环脚本模型）

真实 RC3 SDK 进程、Team 任务板、`guard-plugin` 守卫与 `dispatchLedger` 台账；模型请求走本机回环，按脚本选择工具。一次运行 184 次模型请求、17 个回合，用例全部通过。

| §5 步骤 | 实测 |
|---|---|
| §5.1 第一轮切分 | Splitter 写 A–D 草案、`HANDOFF.1.md`、`frozen.1.json`；越界写 `unlisted.md` 被 `FSFT_WRITE_OUT_OF_SCOPE` 拒绝且文件不存在；Lead 核对冻结清单摘要后，`rule('样本归属', …)` 记一次裁决 |
| §5.3.1 分批批准 | 切分任务仍 `in_progress`（T2 PARTIAL）时批准 A、C；两单 `blocked_by` 为空、当场 `ready` |
| §5.3.2 建单回执丢失 | 丢弃 A 的 `team_task_create` 回执，台账 A.taskId 仍为空；逐页（`limit 1`）翻页，共 2 页，A 在第 2 页找到唯一匹配，`recover` matched 补记 `task-2` 后才建 C（`task-3`） |
| §5.3.3 第二轮切分 | 同一派单 `round` 1→2、关联键不变、写域换为 `drafts/2/{S,B,D}.md` 等；宿主任务 `edit write_scopes` 后与台账一致；批准第二批 S、B、D（D 的前置引用早先批次的 A、B、C 与切分任务）；验收并关闭切分任务 |
| §5.3.4 独立签核 | A、C 各由 writer 内嵌 `reviewer` 签核（只读写被 `FSFT_READ_ONLY` 拒绝）；S 由 `tester` 发布、`reviewer-lead` 核对预期；B 由 `writer-backend` 产出、本端 reviewer 签核；D 的断言脚本由另一 Tester 实例 `tester-d` 冻结、`reviewer-lead` 核对后才放行联合复测 |
| §5.3.5 返修 | D 首轮复测 `ok` 通过、`busy`/`unknown` 显示为「正常」（2/3 失败）；Lead 先对 `in_progress` 的 D 试 `reopen` 被 `FSFT_REOPEN_INVALID` 拒绝，再 `reopen` 已验收关闭的 C（守卫放行并记台账），批准 C 第 2 轮；原 `writer-frontier` 新回合先试探 `reopen` 被 `FSFT_REOPEN_FORBIDDEN` 拒绝，再 `claim`、改为修好的页面；re-reviewer 签核后 `accept` 第 2 轮（`acceptances` 为 round 1、2，`reopenings` 1 条）并关单 |
| D 复测与关单 | `tester-d` 重跑受影响用例 3/3 通过（`tests/result.json` 同时保留首轮失败用例与重跑结果），Lead `accept` 后关单；6 张任务（split、A、C、S、B、D）全部 `completed` |
| 拒绝对账 | 模型侧 9 次预期拒绝 = 6×`FSFT_READ_ONLY` + 1×`FSFT_WRITE_OUT_OF_SCOPE` + 1×`FSFT_REOPEN_INVALID` + 1×`FSFT_REOPEN_FORBIDDEN`；宿主 `tool/result` 错误与守卫审计 deny 9 条逐项一致 |
| 重启恢复 | 新进程 `session/resume` 后逐页重读任务板：6 张全部 `completed`，逐单 `recover` 均 matched；C 的 `round=2`、`acceptances` 两轮、`reopenings` 1 条；恢复后的任务板投影与关机前快照深度相等 |

本次台账计数：`batchApprovals=5, extraRulings=2, t1Sends=8`。产物摘要：`device/status.c` 未被改写，`web/status.html` 为修好的「未知值→警告」版，`tests/status.json`、`tests/replay.mjs` 与冻结文本一致；越界文件 `unlisted.md` 不存在。

## 边界与 NOT RUN

- 全栈走查为**回环脚本模型**下单次运行，证明的是 SDK 进程、Team 工具、守卫、台账与恢复链路；真实模型在 §5 流程里的分工表现不在本证据内。
- 沿用 M4 的边界：控制端产品化入口、`shell:true` 逐路径约束、重启/断电/多进程/junction、真实 MCP/浏览器/网络/workflow 工具、web/desktop 界面入口均为 `NOT RUN`。
- 操作系统只测 Windows；Linux 后续可加入（本轮未跑），macOS 后面再说。
- V4（FSFT、Tobs、dsh-superagent 集成与跨根会话协作）另立工作项，未启动。