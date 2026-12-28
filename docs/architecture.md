# SmartPi 的架构取舍

[返回项目首页](../README.md)

SmartPi 从一个问题出发：当人可以同时委托多个长任务时，工作台凭什么告诉用户「这件事做完了，这几个文件是它的产出，现在轮到你做决定」？

## 1. 哪些状态由谁维护

早期的 LLM 插件用自研 ReAct 循环探索工具调用和工作流。引入 Pi 后，如果宿主仍维护一份独立的推理过程、工具列表和会话正文，就要在中断、恢复、切换模型时同时修复两份状态。SmartPi 通过进程边界分工。

| 层 | 负责 | 实现 |
| --- | --- | --- |
| 运行时 | 模型循环、工具与扩展、会话正文 | 外部 `pi` 或实验性的 `prime-agent` 进程，经 JSONL RPC 通信 |
| 宿主 | 面板、委托与排队、事件解释、通知、恢复 | [LLMPlugin](../src/core/LLMPlugin.ts) · [PiAgentService](../src/services/PiAgentService.ts) |
| 工作区 | 笔记引用、文件变更、会话入口、任务总览 | [SessionIndex](../src/sessions/SessionIndex.ts) · [SessionStore](../src/sessions/SessionStore.ts) · [taskBoard](../src/ui/taskBoard.ts) |
| 决策辅助 | 独立生成与保存面向人的简报 | [Briefer 核心](../src/briefer/core/engine.ts) · [Obsidian 适配器](../src/briefer/smartpi/BrieferBridge.ts) |

会话正文以运行时写出的 JSONL 为准。宿主在 `data.json` 中保存标题、置顶、产出路径等元数据。事件流没有给出答复时，[回读逻辑](../src/core/durableReply.ts)只接受本轮开始之后写入的助手消息，避免误用上一轮结果。

**代价**　宿主要理解后端的具体事件语义。Pi 的 `agent_settled` 和 Prime 的 `agent_end` 不能直接映射为同一个「完成」事件。[对照实验](child-liveness.md)展示了这个差异。

## 2. 关闭面板后，谁接收结果

[多面板实现](https://github.com/WaterTaoMind/SmartPi/commit/a9b792576ebac7dba19a7a2a2c07f53eb8e455e3)给各面板独立的进程和会话。关闭运行中的标签页时，插件保留后台任务，并让状态栏继续显示。通知点击通过面板和会话标识定位原任务。

- 原面板还在，直接聚焦它。
- 原面板已关闭，打开同一会话的回放。后台任务仍在运行时只读，避免再次发起一份任务。
- 退出 Obsidian 或停用插件会关闭宿主进程和它管理的子进程。这里的后台执行仅限应用仍在运行期间。

[通知与任务总览的实现](https://github.com/WaterTaoMind/SmartPi/commit/9dd0c0bded8f2e36c68aed42d319419871f9c3fb) · [任务分组测试](../scripts/task-board-test.mjs) · [通知策略测试](../scripts/notification-policy-test.mjs)

## 3. 两个任务同时写文件，归给谁

Obsidian 的文件事件只说明某路径发生了变化。两个面板的运行时间一旦重叠，用时间窗口认领文件就可能把别人的成果写进当前会话。

早期实现尝试[排除其他面板已经认领的路径](https://github.com/WaterTaoMind/SmartPi/commit/988fa867be6c8b9aba6085d558681f401f9a8ca9)。子任务写文件、父任务只回传清单时，这条规则仍会漏掉归属线索。后续将条件收紧为[当前任务有对应路径证据才列出](https://github.com/WaterTaoMind/SmartPi/commit/c5d78851ad9c85022166de799f4b3f78034cd563)。

| 观察到的路径 | 任务 A 提到 | 任务 B 提到 | 清单中的归属 |
| --- | --- | --- | --- |
| `AgentOutputs/a.md` | 是 | 否 | A |
| `AgentOutputs/b.md` | 否 | 是 | B |
| `AgentOutputs/manual.md` | 否 | 否 | 无 |

路径证据来自工具参数、写入确认或输出清单。还要通过时间、目录和文件类型过滤。这个策略接受漏列，尽量避免错误归属。多个任务都明确提到同一条路径时，文件仍有可能同时出现在两份清单里。清单只辅助核对，不能证明文件作者。

[过滤实现](../src/ui/runArtifacts.ts) · [并发与异常输入测试](../scripts/run-artifacts-test.mjs)

## 4. 如何让人快速判断下一步

长任务完成后，读完工具日志再决定下一步会打断当前工作。Briefer 把两个问题拆开处理。

| 用户的问题 | 输入和生命周期 |
| --- | --- |
| 这一轮交付了什么 | 只取本轮最终答复，独立生成摘要和图示。单次调用，关闭该调用的 CLI 日志。 |
| 接下来有哪些选择 | 结合用户目标、约束、上次选择与近期交付，按会话延续独立的 `--cid`。 |

两路调用可并行。界面先用确定性逻辑显示初始卡片，每路结果独立更新。摘要生成失败时，决策建议仍可出现。工具轨迹与中间消息不直接拼入这两个提示词。简报存放在独立目录，只有用户选中、编辑并发送的内容才进入下一轮 Agent 请求。

[分拆提交](https://github.com/WaterTaoMind/SmartPi/commit/b27b5d4c40600590a1b45ca767dbd31b491f3fe4) · [输入边界](../scripts/briefer-input-contract-test.mjs) · [建议交互](../scripts/briefer-suggestion-test.mjs) · [首轮会话 ID 修正](https://github.com/WaterTaoMind/SmartPi/commit/71b4c978b80bcbaa050317e9baeb81e4f4488c43)

## 5. 开发时如何验证

遇到时序问题，先把观察到的事件缩成最小输入序列，再让模拟进程走真实 RPC 通道。遇到归属或上下文问题，把判断提取为纯函数，分别覆盖需要显示、必须排除和信息不足的情况。这样修改宿主实现时，可以用同一组输入复查行为。

[协作约定](../AGENTS.md) · [测试入口](../scripts/test.mjs) · [实机验证边界](setup.md)
