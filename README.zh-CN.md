# OMP Orchestrator

[English](README.md)

**Planner** 负责调查和规划，**Executor** 负责改代码、跑检查。两个模型在同一条 OMP 会话里交接，都能看到计划、工具结果和审查反馈。

多步任务中，Planner 和 Executor 共用一份 OMP 原生 `todo` 清单。Executor 随执行进度更新已验证的步骤，Planner 在交接后核对验收结果。只读助手不能修改清单。

在 Goal 模式下，Planner 逐项验收目标后调用 `goal({"op":"complete"})`，需要用户决策时可使用 `ask`。Executor 可用 `wait` 等待后台检查，再交回验证结果。

恢复会话后，Planner 以当前工具和回执为准。需要确认目标状态时可用 `goal({"op":"get"})` 查询。没有活动目标时正常交付，无需切换角色。

## 快速开始

已实测的基准版本为 OMP 19.7.0。请先在 OMP 中完成两个模型的认证。模型供应商可能收到项目内容，调用费用按各自的计费规则计算。

请先禁用或卸载注册了 `orchestrator/auto` 的旧插件，包括 `omp-fusion-lite`。

```sh
omp plugin install github:flyfox141/omp-orchestrator
omp plugin list
omp
```

进入 OMP 后依次运行以下命令。在设置菜单中选择两个普通模型。

```text
/orchestrator setup
/model orchestrator/auto
/orchestrator status
```

可在空目录中试试这个任务。

> 规划一个从标准输入读取整数并求和的 Python 命令行工具。交给 Executor 实现，测试空输入和负数，然后交回 Planner 审查测试结果。

## 协作方式

完整计划默认只放在 `exit_plan_mode(plan)` 里，展开交接记录即可查看。需要先审阅计划时，可以要求 Planner 等你确认后再交接。交接本身不会在项目里创建文件。如果需要 `PLAN.md`，请在请求中说明，Executor 会按 Planner 确定的内容写入文件。

新请求从 Planner 开始。它可以直接回答，也可以通过 `exit_plan_mode` 提交计划。Executor 完成任务或需要决策时，用 `enter_plan_mode` 交回报告。连续完成 30 次模型响应后，会自动交还 Planner 审查。一次响应可以包含多个工具调用；第 30 次响应调用的工具会先执行完，再交还 Planner。

后续请求和状态询问复用已有证据与计划，Planner 不会仅为复述进度而交接。需求变化时附带相关已批准计划以及增量和检查；新目标单独处理。

Planner 可以派发 `scout`、`reviewer` 和 `security-reviewer`。插件将这些助手限制为只读调查和汇报，禁止执行 Shell 命令。Executor 不能派发 OMP 子代理。这些限制作用于 OMP 工具，Executor 仍可按宿主权限运行命令。

模型角色依次回退到 `planner → lead → task` 和 `executor → sidekick → smol`。用 `/orchestrator planner` 或 `/orchestrator executor` 单独更换一个模型。更改角色（包括别名目标更新）会在下一次请求生效，不会重置阶段进度或执行器计数。

用 `/orchestrator ui` 调整显示， `/orchestrator usage` 查看费用， `/orchestrator language zh` 切换到中文。用 `/orchestrator off` 返回 Planner 模型。

状态栏中的规划与执行模型和 `/orchestrator todo` 只读视图使用相同的主题色。已完成任务按标记完成的角色着色，归属不明的任务保持灰色。用 ↑/↓ 或 j/k 滚动，按 q、Esc 或 Enter（原生或 Kitty 编码按键）关闭全屏视图并返回原生列表。

自动显示默认关闭。`/orchestrator todo` 仍可手动打开视图。用 `/orchestrator todo auto` 开启自动显示：仅在本轮更新任务、工作结束、输入框为空且无排队消息、至少有一个已完成任务，并且最终助手回复不是以 ? 或 ？ 结尾的直接提问（忽略末尾格式和空白）时打开。仅有规划、没有已完成任务，或正在等待你回答问题时会保持关闭。用 `/orchestrator todo manual` 再次关闭自动显示。恢复会话后仍保留你的选择。此设置只控制视图，未完成任务提醒由 OMP 单独管理。

`/orchestrator cache`、`status` 和 `usage` 显示当前分支中所选模型上次的缓存命中率。两个角色共用模型时，按记录的阶段区分。剩余时间根据请求时间和返回的缓存档位估算，缺少档位时显示未知。查看统计不会发送模型请求。`status` 和 `usage` 还会显示当前分支中成功的 `exit_plan_mode`、`enter_plan_mode` 工具回执以及 30 次响应自动审查的次数。`/orchestrator cache` 输出保持不变。

在同一会话中切换到普通模型后，首个请求会提醒模型直接继续任务，停止使用交接工具。历史计划和工具结果依然保留。

可独立安装，也能和 [omp-fusion](https://github.com/flyfox141/omp-fusion) 同时安装。

## 开发

[OMP 兼容性检查](https://github.com/flyfox141/omp-orchestrator/actions/workflows/omp-compatibility.yml) 在推送到 `main`、提交拉取请求时以及每天运行，也支持手动触发。升级前请查看运行摘要中的 SDK 版本，确认 `pinned` 和 `latest` 均通过。检查包括类型检查和模拟宿主测试，无需模型凭据，不会自动升级本机 OMP。升级后仍需确认真实模型交接正常。

Node.js 24 · pnpm 11

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
```

[Apache-2.0](LICENSE) · [署名](NOTICE)
