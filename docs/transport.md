# Chat 与 Messages 传输合同

0.6.0-rc.1默认Chat。选用哪条协议应由目标后端的字段转发与控制支持决定，不能只靠搜索一个字段名判断全部链路正确。

## LiteLLM 与 Motor

```yaml
llm-agent-hint:
  baseURL: http://<litellm-host>:8100
  apiKeyEnv: MODEL_API_KEY
  agentHint:
    wireFormat: motor
    priority: dynamic
    cachePolicy: dynamic
```

将 `<litellm-host>` 替换为 DSH 容器可访问的网关主机。请求头模式将 UTF-8 JSON 编成无填充 Base64URL 放进 `X-Agent-Hint`。

| `wireFormat` | 普通请求 | 控制请求 |
| --- | --- | --- |
| `motor`（默认） | 请求头，优先级字段为顶层 `priority` | body，使用 `agent_hint.session_control` |
| `body` | body，可配置静态 `cacheControl` | body，使用 `agent_hint.session_control` |
| `header` | 请求头，优先级字段为 `priority_control.priority` | 请求头，使用 `context_management` |

`motor` 模式适配先校验 body 再解码请求头的 Motor 入口。网关需要向 Motor 透传普通请求的 `X-Agent-Hint`，并保留控制请求的 body 字段。`header` 适用于会在非空校验前识别 header 管理请求的后端。

- 请求头模式的普通请求携带 `session_id`、`state`、`call_index`、`epoch`。父 ID 必须来自 DSH 明确记录的历史分叉。每次成功压缩递增 epoch。只有 `header` 模式的 compact 在控制请求中指定压缩前的 epoch，`motor` 与 `body` 沿用旧协议的会话级语义。
- 用户回合首步优先级为 3（user_waiting），工具续步为 1（critical_path）。动态缓存的 TTL 为最近一次响应结束到下次调用间隔的两倍，限制为 60–3600 秒，缺少样本时取 600 秒。消息偏移取实际 wire 消息数组长度。短前缀、压缩改写后的请求、模型或工具名集合变更时跳过缓存声明。
- `priority: omit` 与 `cachePolicy: omit` 可分别关闭两类调度提示用于 A/B 对照。后台请求、匿名请求及默认回退中的会话均不发 Hint。
- 控制请求发送 `messages: []` 和 `stream: false`。`motor` 与 `body` 由 Motor 把 body 动词映射为缓存编辑，`header` 直接传 `context_management.manage_request: true` 和对应编辑。pause 请求 offload，resume 请求 prefetch，stop 和 compact 请求 evict。
- 验收时，用同一新会话的 ID 比对插件 trace 中的 `header`（普通请求）或 `hint.session_control`（Motor 模式的控制请求）和引擎日志。先核对 start/append，再触发 pause/resume，核对执行端的 offload/prefetch 结果。插件收到 HTTP 200 只证明请求被接受。

[上游协议设计](https://github.com/evan7ang/dsh-agent-hints/blob/95a4637/docs/design/20261125-01-merged-header-protocol.md)

## 端点

Chat的数据和控制共用URL规范化：根地址补`/v1/chat/completions`，已有`/v1`不重复。Messages使用官方适配器的数据面，控制仍走Chat入口。

历史原厂镜像的Messages入口曾丢弃agent_hint，而Chat入口可保存该字段；这是v0.5.x默认切换的依据。它不意味着所有版本镜像都有相同行为，当前候选需在目标镜像上重新验证。

## 消息投影

Chat保留system/developer/user/assistant/tool角色；tool结果发送tool_call_id，assistant调用发送相应id/name/arguments。assistant reasoning历史映射为reasoning_content。当前工具完整声明每次发送；历史tool-addition/removal标记按不支持原生工具更新的合同移除，developer文字指令保留。

Chat声明文本能力。未由宿主转换的原生图片/文件与未知内容明确报UNSUPPORTED_CONTENT；不会静默变成空输入。Messages附件能力依赖官方实现。Chat不执行Messages专用扩展注册表的prepare回调；通用LLM waterfall仍由宿主执行。

## 流

支持LF/CRLF/CR、跨字节与多行data。DONE结束流并取消剩余body。存在合法finish_reason的完整EOF可结束；缺失finish、非法JSON、未结束事件、流内error均不能报告正常stop。空正常答案报EMPTY_RESPONSE。content_filter报REFUSAL，未知finish reason报MALFORMED_RESPONSE。

工具 id/name/arguments 允许分片。rc.7 在真实 tool ID 可用后立即交付暂态 tool-call-delta；名称按累计值更新，参数按未交付片段递增，避免把纯工具请求的首 token 一律延迟到终态。若 ID 尚未到达，暂存其片段，不伪造 ID。暂态增量不授权执行：所有并行调用身份与完整 JSON 在正常终态前统一校验，失败不完成任何工具块。无参数的正常调用保留 `{}` 默认值。

正常终态前，每个已打开的 text/reasoning/tool-call 块均发送携带累计内容的 block-end，再输出 usage/finish，兼容 DSH 官方 llm/invariant。length 终态可关闭原始截断块，保留不完整内容而不补造身份/JSON；stock BlockAssembler 在 max-tokens 下丢弃所有工具块，AgentLoop 不执行它们。错误/取消保留失败终态，不把残缺工具转成成功调用。直接消费原始适配器流的调用方也必须等终态校验后才能执行工具。单个 SSE 行/事件限制4MiB。

DSH 首 token 是宿主收到有效 text/reasoning/tool 增量的时间，不等于精确 HTTP TTFT。身份元数据不足、宿主屏障、调度和解析仍会带来差异；算法性能评测应独立记录 HTTP 首有效增量与 E2E，不能把本地时序测试当成真实收益。详见[rc.7说明](stream-contract-20261031.md)。

usage 区分未缓存输入与缓存读入。`prompt_tokens` 与 `completion_tokens` 同时为非负安全整数时才记录该样本。缺失或无效的样本保留已有有效计量。可选计数各自校验，缓存读入不得大于输入，推理计数不得大于输出，总数应等于输入和输出之和。无效的可选计数省略，模型正文正常收尾。

Messages 链式扩展共享一个确认回调。如果这批字段中的 `agent_hint` 被插件覆盖或因缓存隔离而省略，整批字段及其确认一起丢弃，避免把未发送的字段记录为已接受。

响应读取、Hint和凭据等待服从signal及配置的流空闲超时。消费者退出会取消响应体。在消费者暂停取数据期间不计入provider idle time。

HTTP鉴权、限流、额度、服务器、超窗与请求错误按宿主代码分类，保留status、request id和Retry-After；providerRetryPolicy供宿主可选重试插件消费。

## 验收边界

本地stock AgentLoop/Tools与压力压缩集成通过不等于真实模型合格。真实文本/工具任务、后端KV动作与消费、异常恢复、输出质量和性能各自需要证据。参见[可靠性合同](reliability.md)与[验证记录](../STANDARDIZATION.md)。
