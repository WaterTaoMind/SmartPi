# SmartPi — Agent Host for a Personal Knowledge Workbench

**个人 Agent 工作台的 Agent Host 层。**

SmartPi 向下接入 Pi/Prime Agent Runtime，向上接入 Obsidian 中的知识、任务和工作流，为个人知识工作提供异步委托、人工决策、上下文治理、证据与验收。Obsidian 是界面与知识层，不是产品边界；SmartPi 的核心是 Agent Host。

[系统架构与取舍](docs/architecture.md) · [任务完成判定实验](docs/child-liveness.md) · [本地安装与数据边界](docs/setup.md) · [脱敏示例](examples/README.md)

## 为什么做这个

Coding Agent 已经在软件行业验证了能力；个人知识工作还需要解决另外几个问题：

- 任务要能异步委托，离开后还能继续、恢复和验收；
- 上下文要来自个人知识库，而不是每次重新粘贴；
- 长任务要能被人监督：什么时候需要决策、什么时候是假完成、哪些文件属于这次执行；
- Agent 的产出速度通常超过人的理解带宽，需要一层“认知卸载”。

SmartPi 不重新造 Agent 循环。它复用 Pi/Prime 的推理、工具调用和会话管理，把精力放在 Agent 与个人知识工作之间的 Host 层。

## 系统结构

```
Obsidian 知识库：笔记、Skills、Protocols、TaskNotes、证据
        │
        ▼
SmartPi — Agent Host
  任务委托 / 会话恢复 / 通知 / 产出归属 / 任务完成判定
  Briefer — 独立生成摘要、图示与下一步建议
        │  JSONL RPC
        ▼
Pi / Prime Agent Runtime
  模型循环 / 工具调用 / 扩展 / 会话 JSONL
```

三层：

- **Agent Host**：RPC 生命周期、任务/会话管理、通知与恢复。
- **Personal Agent Environment**：知识上下文（`@note` / `@note:full`）、Skills、Protocols、TaskNotes、证据。
- **Agent Workflows**：阅读研究、知识整理、邮件自动化、软件开发等。

SmartPi 仓库实现 Agent Host 和 Briefer；Obsidian 中的笔记、Skills、Protocols、TaskNotes 属于工作环境，通常不在本仓库中。脱敏示例见 [examples/](examples/README.md)。

## 从委托到验收

| 用户要做的事 | SmartPi 如何支持 |
| --- | --- |
| 给出上下文 | `@note` 发送当前笔记的路径、元数据和摘要；`@note:full` 按需展开全文。 |
| 异步推进任务 | 每个面板对应独立 Agent 进程；面板关闭后，应用运行期间任务继续执行并保留后台状态。 |
| 核对交付 | 从文件变更中只列出有本轮任务证据的 Markdown 产物，避免把别人的输出误归给当前任务。 |
| 决定下一步 | 可选的 Briefer 独立生成摘要、图示和下一步建议；建议只填入输入框，用户确认后才发送。 |
| 回来继续 | 通知定位到原会话；原面板关闭时可打开同一会话的回放，避免重复发起任务。 |

## 核心设计与取舍

- **复用成熟 Runtime，不重造 Agent 循环**：Pi/Prime 负责模型循环、工具、扩展和会话正文；SmartPi 负责 Host、上下文、任务和验收。Runtime 可以替换，个人知识和工作流层不变。
- **任务完成不等于父 Agent 结束**：一个请求可能包含仍在运行的子任务；SmartPi 跟踪活跃子任务，受限地判断“完成”，避免提前把等待消息当结果。
- **产出归属靠证据**：文件系统事件本身不能证明是谁写的；SmartPi 只列出有任务证据的产物，宁可漏列也不误归。
- **Briefer 是独立层**：摘要和下一步建议不写回主 Agent 上下文；用户决定是否采用。这是认知卸载，不是自动接管。
- **Obsidian 是界面与知识层**：复用它的编辑器、笔记库和图谱，而不是把产品做成一个孤立的聊天窗口。

更多实现细节：[docs/architecture.md](docs/architecture.md)。

## 演示与验证

```sh
npm ci
npm run demo
npm test
npm run build
```

`npm run demo` 使用模拟 RPC 进程复现“父 Agent 结束但子任务仍在运行”的完成判定，不依赖 Obsidian 或模型密钥。测试覆盖任务状态、通知、产出归属、Briefer 输入边界与会话恢复；真实 Pi 检查见 [docs/setup.md](docs/setup.md)。

## 当前状态与限制

- 个人研究与产品原型，单用户、macOS、Node.js 24 / npm 11 验证；
- Pi 是默认后端，Prime 为实验性后端；两者都在仓库之外；
- Briefer 在新安装中默认关闭，需要本地 `llm` CLI 与模型配置；
- 真实笔记库、Skills、Protocols、TaskNotes 不在本仓库；示例为合成数据；
- 离线测试不能证明所有运行时版本、真实模型输出或桌面 UI 都正常。

## 相关

- 2026 年 SmartPi 是 2024–2026 年 LLM Plugin 产品线的当前代；LLM Plugin 保留在 [WaterTaoMind](https://github.com/WaterTaoMind) 的 `llm-plugin` 仓库。
- 脱敏示例：[examples/README.md](examples/README.md)

## License

MIT
