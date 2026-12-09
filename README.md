# DSH AgentHint

为 **DSH 0.2.2-rc.1** 增加 **DeepSeek (agent-hint)** 路由。普通请求携带会话 Hint，生命周期事件向兼容协调器发送控制请求。无需修改 DSH 核心。[English](README.en.md)

当前 main 默认使用 `agentHint.wireFormat: motor`。普通推理通过 `X-Agent-Hint` 传递调度信息，控制请求通过 JSON body 的 `agent_hint.session_control` 发送。LiteLLM 需要向目标 Motor 转发该请求头。依赖旧版 body 协议的部署可以显式设置 `agentHint.wireFormat: body`。真实网关、引擎动作及性能需按目标版本验收。

## 安装

从 GitHub main 安装，生产验收时可将 main 换成审核过的提交 SHA。

```sh
dsh plugin --profile <你的profile> add 'github:sasimoreyang-ai/dsh-agenthint#main'
```

也可以在源码目录 `npm ci && npm run check && npm pack`，再安装生成的 tarball：

```sh
dsh plugin --profile <你的profile> add /绝对路径/sasimoreyang-ai-dsh-llm-agent-hint-0.7.0-rc.1.tgz
```

重启相应 DSH 实例，选择 **DeepSeek (agent-hint)** 并新建会话。插件不会自动切换已有会话的 provider。需要 Node `^22.19.0 || >=24`、pnpm 与 DSH **0.2.2-rc.1**。包内已包含构建产物；本包未发布 npm registry。

## 什么时候无需重复配置

如果已有活动的 **`llm-deepseek`** 源路由，且其后端支持选定协议的 `agent_hint` 与 session-control，插件可复用实际端点、模型目录、生成设置和适用的凭据引用。

| 设置 | 优先级 |
| --- | --- |
| 地址 | 插件显式值 → 活动源路由 → `DSH_AGENT_HINT_BASE_URL` → localhost:1025 |
| 模型目录 | 插件显式目录（包括空数组）→ 源实际目录（包括官方默认值）→ 空 |
| 生成/传输参数 | 插件显式值 → 源实际值 → 官方协议默认值 |
| 凭据 | 插件显式 `apiKeyEnv` → 同一完整端点的源引用（可关闭） |

无活动来源且未指定模型时，插件不会猜测模型。`llm-pi-ai` 不在继承范围内。通用 DeepSeek/OpenAI 服务不一定接受 Hint 字段；“原模型可用”不自动证明其支持 KV 控制。详见 [配置继承](docs/endpoint-inheritance.md)。

## 协议与内容

默认 `transport: chat`，数据与控制均走 `/v1/chat/completions`，兼容已有 `/v1` 根地址。`transport: messages` 保留官方 Messages 适配器，要求后端 Messages 入口声明并转发 Hint。

Chat 保留 system/developer/user/assistant/tool 角色、工具调用ID与结果、reasoning历史，使用完整当前工具声明。原生图片/文件或未知内容块明确报 `UNSUPPORTED_CONTENT`，不再静默丢弃；模型能力声明为文本。真实宿主可能先把附件投影成可读的文本句柄。Messages 的附件能力由官方适配器提供。详见 [传输合同](docs/transport.md)。

## 实际信号

默认请求头包含 `session`、逐轮优先级和满足条件时的缓存 TTL 与消息偏移。首个请求声明 `start`，后续声明 `append`。控制请求携带明确的缓存操作。后台任务和匿名请求跳过 Hint。协议选择、参数和部署验收见[传输合同](docs/transport.md)。

| 信号 | 触发条件 | 意图 |
| --- | --- | --- |
| start | 新会话首个普通请求，HTTP接受后提交记账 | 登记 |
| pause | 另一会话普通请求被接受，前一会话空闲且其在途流结束 | 请求卸载 |
| resume | 有历史/已暂停会话的普通请求前，或当前会话首次观察到非空草稿编辑 | 请求预取 |
| compact | 已使用路由的会话成功完成上下文压缩 | 请求驱逐 |
| stop | 会话销毁或成功归档 | 请求驱逐 |

浏览器每个连接世代通过一次只读 `available` RPC 检查服务，不依赖不存在的自动生成客户端 Remote 命名空间；探测成功后挂载观察器，断连或卸载时撤销。观察器限定在当前 composer 内，监听 `beforeinput`、`paste` 与 `input`，只通过 `composing` 上传 sessionId。已有草稿的继续编辑和同长度替换可以通知，持续编辑不重复通知，清空后可以重新通知。桥接器只对已知且符合恢复条件的会话发送 resume。

挂载、切页和异步恢复旧草稿本身都不发送 composing。事件定位依赖目标 DSH 0.2.2-rc.1 的 composer DOM 标记；标记不存在、探测失败或编辑发生在监听器挂载前时，普通请求前 resume 仍可兜底，不保证输入阶段提前量。旧 `activated` RPC 仅为兼容保留，当前客户端不调用。单纯切页不触发 pause，pause 仍以其他会话的普通请求被接受为条件。HTTP 2xx 只代表HTTP接受，不能证明实际KV动作完成。

Chat 只用有效的输入和输出计数更新用量，并丢弃无效的可选计数。完整正文可以正常收尾，用量缺失时保留未知状态。详见[传输合同](docs/transport.md)。

## 故障策略

- resume 是 advisory：默认等待2秒后可继续普通推理。只重试明确的 HTTP 408/429/5xx，默认一次；明确失败后经过1秒冷却可以再次触发。
- pause、compact 和 stop 各发一次。同会话的缓存变更与模型流按序执行。控制请求默认共享 60 秒总预算，普通请求等待变更队列的预算默认 65 秒。
- 卸载取消尚未派发的队列与重试，并取消在途请求信号；不能撤回后端已经收到的操作。
- pause/stop 的结果未知会告警，同一会话仍可携带 Hint。若 compact 结果未知，或普通请求等到期限时仍有缓存变更尚未完成，当前插件实例隔离旧缓存标识，同一会话保留历史并继续发送普通推理请求。使用依赖会话缓存的自定义后端时，可将 `agentHint.sessionControl.continueWithoutHint` 设为 `false` 保留严格屏障。

隔离状态不持久化，也不提供跨实例 fencing。后端异步完成仍需后端完成确认/版本协议。详见 [可靠性与验收边界](docs/reliability.md)。

## 开关与配置

```yaml
- id: llm-agent-hint
  config:
    transport: chat
    inheritCredentials: false  # 可选：不复用源凭据
    agentHint:
      sessionControl:
        enabled: false        # 可选：仅保留静态会话Hint，不自动start
```

`agentHint.enabled: false` 关闭全部 Hint 与控制，保留普通协议路由。显式部署示例见 `examples/web.patch.yml`。共享服务升级前应核对目标、协调窗口并保留可回退版本。

## 验证状态

本候选的回归包含真实 stock Loader、AgentLoop、Tools、TokenMeter 与 BasicCompaction：工具两步闭环、压力自动摘要、compact信号、后台不记账及配置更新。模型HTTP为可控本地fixture，不能代替真实模型/KV验收。当前执行记录见 [STANDARDIZATION.md](STANDARDIZATION.md)。

Chat 会输出与块匹配的 block-end，并在工具 ID 可用后及时输出名称/参数增量。增量是暂态数据，不授权执行；所有工具身份与完整 JSON 在正常终态前统一校验，截断、错误和取消不可执行工具。DSH 首 token 仍包含宿主/适配器开销；精确 HTTP TTFT 及预取收益需要独立采集。详见[流协议修复](docs/stream-contract-20261031.md)。

历史 v0.5.x 仓库记录100K长前缀/HBM压力下被动缓存2.35秒、主动预取2.10秒，约10.7% TTFT增量；每场景n=4。91.9%的相对冷态降幅包含外部缓存整体收益。这些是历史特定负载结果，不能当作本候选或一般日常聊天的收益保证。插件不部署模型、不配置memcache，也不承诺无条件加速。

本次修复与验证边界见[2026-10-29修复说明](docs/release-correctness-20261029.md)。[2026-10-26修复说明](docs/manual-review-20261026.md)保留为 rc.2 历史记录，不代表本候选的浏览器触发行为。

## Hint trace

默认开启适配器 Hint trace。记录同时落在**原 DSH 会话日志**（`session.v4.jsonl`，与 `turn/start`、消息等会话事件同处，每次 attempt 只写一条终态记录）和**服务端 stdout**（带 `agent-hint/trace` 前缀，含 `prepared`/`dispatch` 中间态）。会话日志使用 DSH 0.2.2 的 `appendPluginRecord` 通道：记录标记 `ignorable`、不进模型可见 surface、随 fork/resume 携带。

`agentHint.trace.writeToSession: false` 可只保留 stdout 与进程内窗口。配置、节流与降级行为见 [Hint trace](docs/trace.md)。
