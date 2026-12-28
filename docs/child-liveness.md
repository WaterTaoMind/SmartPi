# 一个请求，两个结束信号

[项目首页](../README.md) · [架构取舍](architecture.md)

**要验证的性质**　只要宿主已知仍有活跃子任务，就不能把父 Agent 当前轮的结束当成整个请求完成。父 Agent 恢复后，界面应当只收到一次最终答复。

## 运行当前版本

在仓库根目录执行 `npm ci` 和 `npm run demo`。模拟子进程只负责收发 RPC 消息。进程管理、事件解析、请求归属、计时和回复选择使用仓库里的 [PiAgentService](../src/services/PiAgentService.ts)。

```text
Fake Prime RPC  →  PiAgentService: child starts, parent emits agent_end
After 2.55s of silence, still waiting for the child: true
After the parent resumes: {"resolutions":1,"lastText":"worker-result"}
PASS live-child-blocks-early-settle
```

## 复现前后差异

真实调试中观察到一次长达 19 秒的心跳间隔。下面的[模拟输入](../scripts/settle-test.mjs)把它缩到 3.2 秒左右，仍超过 2 秒的静默窗口。时间从模拟进程收到请求开始计算。

| 模拟时间 | 输入 | 旧行为 | 修复后 |
| --- | --- | --- | --- |
| 40 ms | 子任务报告 `running` | 重置已有计时器 | 记录活跃子任务 |
| 80 ms | 父任务 `agent_end`，消息为 `waiting-for-worker` | 启动 2 秒计时 | 等待活跃子任务清空 |
| 约 2.55 s | 没有新心跳，检查请求 | 已返回等待消息 | 仍然挂起 |
| 3.2 s | 子任务报告 `completed` | 原请求已返回 | 重新允许等待结束 |
| 3.3–3.4 s | 父任务恢复并返回 `worker-result` | 新结果来得太晚 | 等待静默窗口后交付最终结果 |

在含完整主线历史的 Git 克隆中，可将相同的测试分别放到[旧版](https://github.com/WaterTaoMind/SmartPi/commit/7191c8759fe053cbc84a7c7695ebe9b287cb06ab)与[修复版](https://github.com/WaterTaoMind/SmartPi/commit/5f49738bc277079a575463c5205b3a766852a2fa)执行。以下命令只在新建的临时目录展开历史源码，当前工作区保持原样。先在仓库根目录运行 `npm ci`。

```sh
root="$PWD"
temp="$(mktemp -d)"
for rev in 7191c87 5f49738; do
  echo "Testing $rev"
  dir="$temp/$rev"
  mkdir -p "$dir/scripts"
  git archive "$rev" src | tar -xf - -C "$dir"
  cp scripts/test.mjs scripts/settle-test.mjs "$dir/scripts/"
  ln -s "$root/node_modules" "$dir/node_modules"
  node "$dir/scripts/test.mjs" --demo || echo "Check the result for $rev"
done
```

预期旧版在 `live-child-blocks-early-settle` 断言失败，输出 `waiting-for-worker`。修复版应通过，输出 `worker-result`。模块加载失败或进程启动失败不能用来证明这个差异。

## 适用范围

测试覆盖的是一条具体的事件序列，不衡量模型能力、线上成功率或真实运行时的兼容范围。缺失子任务终态或上下文压缩后没有继续运行等情形仍可能造成长时间等待。完整测试另有一项压缩场景观察，详见[已知限制](setup.md)。
