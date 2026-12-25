# M2.1 · T1 草案离线校验

在仓库根目录使用 Node.js 24.2+ 运行。命令只读取本地文件，模型请求为零。组织规则见 [M1 修订 0.6](../docs/M1-具名角色与席位契约.md)。

```sh
node m2/validate.mjs m2/examples/split.json
node m2/validate.mjs m2/examples/status.json
node --test m2/validate.test.mjs
```

[切分单](examples/split.json) 是 §5.1 的第一轮授权示例。[执行批次](examples/status.json) 展示 §5.3 裁决后的任务组合。两份示例使用本仓 M1 文档作为可复算的演示契约，示例中的工程文件、证据路径和实例 ID 为占位值。

成功时 stdout 返回 `valid: true`、依赖顺序、各单的角色、席位、文件清单、建单关联键和建议。退出码 1 时读取 stderr 中的 `error`，修订后重跑。若 B、D 同时声明写 `tests/status.json`，校验器会报告冲突。按示例让 S 独占写入，B 依赖 S，D 通过 B 引用同版样本。

## 填写一批任务

复制示例，按同一 Team、同一交付目标和同一冻结契约填写。前后端共同交付时将两端任务放在同一份计划中，即使它们分批批准。依赖项应包含在计划内，或为本队台账里已获批的派单编号（`validate(plan, root, approved)` 的可选第三参数，由台账批准入口传入；后一批草案引用早先批次任务时使用）。

- `version` 为数据格式版本。`teamRoot` 区分同名团队，`batchId` 在创建切分任务前确定。`contract.file` 是相对当前工作目录的文件，`sha256` 取获批原始字节的 64 位小写十六进制摘要。契约变化时先按 M1 §3.3 判断是否需要新任务。
- `bindings` 按实例 ID 映射到[注册表](roles.json)的完整逻辑席位。不同实例可先后承接同一席位。每个实现 slice 使用独立 writer。交付计划中的角色从席位查得。
- `tasks` 每项填写唯一 `id`、`assignee`、执行轮次 `round`、契约节号 `section`、目标 `goal`、步数 `budgetSteps`、停止线 `stop`、前置草案编号 `dependsOn`、写域 `writes`、退出判据 `acceptance` 与证据指针 `evidence`。
- 首张切分单的 `id` 固定为 `split`，`createdRound` 默认 1。执行单填写原始切分任务 ID `splitTaskId` 和获批草案轮次 `splitRound`。返修时只推进执行轮次，保留原建单信息。`key` 用于 M1 §4.3 的台账对账，`dependsOn` 在宿主建单时再换成实际任务 ID。
- `writes` 以角色允许的类别分组，逐文件列出相对路径，使用正斜杠。只读席位填 `{}`。切分员另填 `directory`，按示例列出相对于该目录的 `drafts/<轮次>/*.md` 文件、交接书和清单。实际填值须展开为具体文件名。同一文件只指定一位写入者，检查时忽略大小写。
- `checkpoints` 每项写明涉及的任务、触发条件、证据、签核实例和放行条件。Tester 的 `testScope` 取具体 writer 席位或 `integration`，分别交本端 reviewer 或 reviewer-lead 签核。全栈与 FPGA 计划填写三轮 `reviewRounds`。单端填写 `difficulty`（`low`、`medium`、`high`），检查点偏离建议数时给出提示。

## 校验边界

校验器检查计划内的声明与契约文件摘要。Lead 仍须确认项目文件类别、授权范围和判据是否正确。输出的顺序供审核使用，`valid` 只表示静态检查通过。DSH 实例身份、跨批次台账恢复、实际签核与测试结果由宿主阶段取证；写入时的路径解析、权限和互斥由 M3 验证。

## M2.2 · DSH RC3 SDK 烟测

使用 Node.js `^24.22.3`（实测 `24.24.0`）和 `@deepseek-ai/dsh@0.3.0-rc.3`。把已安装的 SDK 入口路径传给脚本，脚本先核对入口所属包的名称与版本：

```sh
node m2/team-smoke.mjs C:/path/to/@deepseek-ai/dsh/lib/bin.js
```

脚本为每次运行创建临时工作区和 `DSH_HOME`，启动真实 `dsh sdk` 进程，并用本机 `127.0.0.1` 的模拟模型按脚本返回工具调用。新会话中，Lead 建切分单和依赖它的前后端子单，分别派给 `splitter`、`writer-frontier` 与嵌套的 `writer-frontier/reviewer`。成员从实际收到的派单消息解析任务 ID，执行真实的建单、领取、完成、消息通知和成员清点。Lead 还以过期 `expected_revision` 发起一次更新，核对宿主拒绝、错误码、模型可见错误文本，并确认被拒后任务的版本、标题和状态未变。进程关闭后，脚本启动新进程执行 `session/resume`，用游标分页读取任务板并与关机前逐项比较。

stdout 按阶段输出 JSON，包含 `requests`、`turns`、`board`，新会话阶段另有 `staleRejection`。模型请求只发往本机回环地址，不调用外部推理服务。请求与轮次数仅属于离线模拟证据，不代表真实模型完成角色任务的能力。真实执行的是 DSH SDK 进程、Team 工具、日志持久化和恢复；本烟测不写产品文件，也不验证角色写权拦截、独立审查权限强制或真实签核，这些属于 [M3](../m3/README.md) 及后续验证。
