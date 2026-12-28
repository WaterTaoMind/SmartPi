# SmartPi

**Obsidian 桌面端的个人 Agent 工作台**

An Obsidian workspace for running long tasks in parallel and reviewing their results.

SmartPi 让你在 Obsidian 中并行委托多个长任务。任务在后台运行时，你可以继续编辑笔记。回来后，任务总览优先列出需要你处理的事项。点击通知即可回到对应会话，核对产出并决定下一步。

[架构与取舍](docs/architecture.md) · [任务完成判定实验](docs/child-liveness.md) · [本地安装与数据边界](docs/setup.md)

## 从委托到验收

| 用户要做的事 | SmartPi 如何支持 |
| --- | --- |
| **给出上下文** | 输入 `@note` 发送当前笔记的路径、元数据和摘要。需要逐字处理时用 `@note:full`。 |
| **并行推进任务** | 一个面板对应一个 Agent 进程。面板关闭后，正在执行的任务可在 Obsidian 内继续。遇到长时间无响应，工作台发出提醒，由用户决定是否停止。 |
| **核对交付** | 从共享笔记库的变更中，只列出有本轮任务证据的 Markdown 文件。通知定位到发起任务的会话。 |
| **决定下一步** | 可选的 Briefer 独立生成摘要、图示和下一步建议。点击建议只会填入输入框，用户确认后才发送。 |

## 架构

SmartPi 通过 JSONL RPC 连接 Pi 或 Prime。运行时负责推理、工具调用和会话记录。工作台跟踪每个任务的状态，将产出关联到对应会话。可选的 Briefer 独立生成决策简报，简报内容不会自动写回 Agent 上下文。

```mermaid
flowchart TD
    U["用户 · Obsidian 工作区"] -->|"委托、确认"| H["SmartPi · 多面板与任务总览"]
    H <-->|"JSONL RPC"| R["Pi / Prime · Agent 运行时"]
    R -->|"工具读写"| V["笔记库"]
    R -->|"会话记录"| J["Session JSONL"]
    J -->|"恢复与核对"| H
    V -->|"文件变更"| H
    H -->|"受限输入"| B["Briefer · 可选的独立模型调用"]
    B -->|"简报与候选操作"| U
```

- **执行与恢复** · [RPC 生命周期](src/services/PiAgentService.ts) · [会话索引](src/sessions/SessionIndex.ts) · [丢失回复时的回读](src/core/durableReply.ts)
- **工作台** · [任务总览](src/ui/taskBoard.ts) · [产出归属](src/ui/runArtifacts.ts) · [笔记上下文](src/core/noteContext.ts)
- **决策辅助** · [独立引擎](src/briefer/core/engine.ts) · [输入约束测试](scripts/briefer-input-contract-test.mjs) · [接入其他宿主](src/briefer/README.md)

## 如何判断任务已经完成

在 Prime 中，一个请求可能跨越多轮内部执行。即使父 Agent 已经发出 `agent_end`，子任务也可能仍在运行。

一次调试中，子任务两次心跳相隔 **19 秒**，超过了宿主设定的 **2 秒** 静默窗口。界面提前将等待消息当成最终结果。SmartPi 现在跟踪活跃子任务，等它们全部结束后才启动静默计时。

| 同一段模拟 RPC 事件 | 超过 2 秒时 | 用户最终收到 |
| --- | --- | --- |
| [按心跳重置计时器](https://github.com/WaterTaoMind/SmartPi/commit/7191c8759fe053cbc84a7c7695ebe9b287cb06ab) | 已结束 | `waiting-for-worker` |
| [跟踪活跃子任务](https://github.com/WaterTaoMind/SmartPi/commit/5f49738bc277079a575463c5205b3a766852a2fa) | 仍在等待 | `worker-result`，交付一次 |

```sh
npm ci
npm run demo
```

演示启动一个模拟 Prime 的本地子进程，通过标准输入输出驱动真实的 [PiAgentService](src/services/PiAgentService.ts)。用 3.2 秒的子任务复现超出静默窗口的情形。无需打开 Obsidian、安装 Agent 或配置模型密钥。[查看两版对照步骤](docs/child-liveness.md)

## 运行与验证

SmartPi 使用 TypeScript 开发，通过 esbuild 打包。默认使用 Pi，Prime 为实验性后端。

当前版本已在 macOS、Node.js 24 和 npm 11 环境下通过生产构建与离线测试。另用 [Pi 1.11.0 的真实进程](scripts/pi-smoke.mjs)核对了会话 ID、状态和命令列表。

```sh
npm run build
npm test
```

实机运行需要另外配置本地 Agent 和模型。Agent 可以读写文件、执行命令并继承本机环境。建议先用隔离的测试环境和非敏感笔记库。Briefer 在新安装中默认关闭。详见[配置、权限与已知限制](docs/setup.md)。

---

[MIT License](LICENSE) · [协作与验证约定](AGENTS.md)
