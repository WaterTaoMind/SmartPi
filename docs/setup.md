# 本地运行与数据边界

[项目首页](../README.md) · [架构取舍](architecture.md)

## 先跑离线检查

在 macOS 下使用 Node.js 24 和 npm 11 验证。脚本使用 POSIX shell，其他平台尚未验证。保留 `package-lock.json`，使用 `npm ci` 安装锁定版本。

```sh
git clone https://github.com/WaterTaoMind/SmartPi.git
cd SmartPi
npm ci
npm run build
npm run demo
npm test
```

- `build` 执行 TypeScript 检查、esbuild 打包及提示词拷贝。
- `demo` 在模拟 RPC 进程上运行[子任务回归用例](child-liveness.md)。
- `test` 发现 `scripts/*-test.mjs`，每个脚本使用独立的临时主目录。`briefer-prompt2-test.mjs` 分别验证独立执行和提示词文件两种输入。安装依赖后，这些检查无需模型或桌面应用。

## 可选的真实 Pi 进程检查

本地参考版本为 [Pi](https://github.com/earendil-works/pi) `@earendil-works/pi-coding-agent@1.11.0`，需要 Node.js 22.19 或以上。按上游说明安装受信任的 CLI，确认可执行文件路径，再执行以下命令。

```sh
node scripts/pi-smoke.mjs "$(command -v pi)"
```

该脚本使用临时工作目录和独立配置，设置 `PI_OFFLINE=1`。除 Obsidian API 使用替身外，实际启动 Pi，检查 `get_state`、会话 ID 一致性和 `get_commands`。它不发送模型请求。出现「未配置密钥」和「新建会话」提示符合预期，最后应输出 `PASS Pi RPC`。

## 在 Obsidian 桌面端试用

**先使用隔离的测试环境和空白笔记库。** 插件能启动本机进程。运行时、工具、扩展可以执行命令和读写文件。测试笔记库本身无法限制进程权限。

1. 在终端确认 Pi 能使用你选择的 provider 和 model。实机发送提示会根据模型配置产生费用。
2. 在测试笔记库的 `.obsidian/plugins/smartpi/` 创建插件目录，将构建产物与源文件按下列结构复制进去。
3. 在 Obsidian 的第三方插件设置中启用 SmartPi。选择 Pi，设置 `Agent Binary Path`、`Provider` 和 `Model`，使用你实际可用的配置。
4. 从命令面板执行 `Open SmartPi`。在一份无敏感信息的测试笔记里使用 `@note`，确认摘要和路径符合预期。需要全文时再用 `@note:full`。
5. 再开一个面板，在两个面板中分别请求生成 `AgentOutputs/a.md` 和 `AgentOutputs/b.md`。检查任务总览、通知归位和产出清单。确认应用内的体验符合预期后再扩大使用范围。

```text
.obsidian/plugins/smartpi/
├── main.js
├── manifest.json
├── styles.css
└── prompts/
    ├── README.md
    ├── summary.md
    └── decision.md
```

Prime 是实验后端，需另行配置 `prime-agent` 及其运行环境。开发机安装版本为 0.10.8。仓库不包含这两个运行时、个人笔记库扩展或模型凭据。自定义工具与命令取决于运行时已安装的扩展。

## 可选简报与数据去向

新安装默认关闭 Briefer。启用前，先在 [LLM CLI](https://llm.datasette.io/) 中验证可用的模型名称，设置 Summary、Decision 和 Fallback 三个模型槽位。开发机上的模型别名可能不适用于你的环境。桌面进程需能找到 `llm` 和对应配置，可显式传入 `SMARTPI_LLM_PATH` 与 `LLM_USER_PATH`。旧版 Obsidian 的 Mermaid 授权需要自行开启。

| 内容 | 去向和注意事项 |
| --- | --- |
| 主 Agent | 通过本机交互式登录 shell 获取环境。可能从环境变量或本地 LLM 配置读取对应 provider 的密钥。提示、文件内容和工具结果可发送给你配置的模型服务。 |
| 笔记引用 | `@note` 包含路径、元数据和摘要。运行时仍可按权限读取原文。`@note:full` 和 `@clipboard` 会展开内容。 |
| 会话与界面状态 | Pi 默认写入笔记库中的 `.pi-sessions/`，Prime 使用 `~/.prime/agent/sessions/`。插件 `data.json` 包含设置和会话元数据。 |
| Briefer | 两路独立调用可能向其他模型服务发送用户输入、交付和相关上下文。输入可能已包含展开的笔记。工具输出不直接拼入简报提示词，但本地事件记录可能包含其片段。 |
| 简报存储 | `.smartpi/briefer/` 下存储卡片、事件和决策会话日志。模型调用参数可能对同机有相应权限的进程可见。 |

笔记库同步和备份也可能复制这些文件。分享故障报告前，请改用构造的最小样例，避免贴出真实会话或环境配置。

## 已知限制

- `npm test` 中的 `INFO compaction-probe=hung` 是单独的观察项。模拟 Prime 在 `compaction_end` 后再无任何事件时，请求在观察期内保持等待。测试没有将这种行为计为通过断言。实际后端能否产生这一序列仍需验证。
- 离线测试不能证明所有版本的运行时、真实模型输出或桌面 UI 都正常。真实 Pi 检查只覆盖 RPC 初始化和部分只读命令。
- 产出清单关注指定范围内的 Markdown 文件，路径证据不足会漏列。它不提供完整文件审计，也不提供安全隔离。
