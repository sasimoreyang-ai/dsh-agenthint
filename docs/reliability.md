# 可靠性合同与迁移

传输层会明确报告不完整流和不支持的消息内容。结果未知的 compact会隔离旧缓存身份，普通对话可使用完整历史继续。

## 控制结果

SessionControlClient返回accepted、failed、unknown或cancelled（附是否派发）。accepted只表示HTTP2xx且响应体正常读取，不是KV completed。超时/网络错误/响应体中断是未知结果；mutation的HTTP408/429/5xx也不证明未执行。

只有 resume 的明确瞬态 HTTP 拒绝允许自动重试。pause、compact 和 stop 各发一次。一次操作固定端点和凭据快照，连接解析、HTTP 读取和退避共享同一个超时预算。

## 会话顺序

浏览器每个连接世代发一次只读 `agentHintSignals/available` 探测（`{args:{}}`），成功后挂载观察器，断连/卸载撤销。真实第三方 Host Remote 不自动产生客户端 `remote.agentHintSignals` 服务。观察器在当前 composer 内监听 `beforeinput`、`paste`、`input`，经认证 RPC 发送 `composing`（`{args:{request:{sessionId}}}`）；已有草稿的后续编辑、同长度替换也可以通知，连续编辑静默，清空后重新允许通知。复用既有 ensureResume 幂等逻辑，只处理已知且符合恢复条件的会话，不创建/启动 Agent。

草稿快照仅用于清空后重新允许通知，不作为编辑证据，因此挂载、切页及异步恢复草稿均静默。DOM 事件定位依赖目标 DSH rc.2 的 `[data-slot="conversation.composer.bar"]`、`[data-composer-input="true"]` 与 contenteditable 标记；缺标记、能力探测失败或监听器挂载前发生编辑时，由普通请求前 resume 兜底，不承诺发送前提前量。`activated` 服务端方法仅为旧客户端兼容保留，当前客户端不调用。输入事件不作为可信用户行为或权限依据。

普通请求在真正进入适配器前取得lease，覆盖prepareCall与stream两种入口，直到模型流完成、错误、取消或迭代器退出才释放。变更操作等待该会话已开始的流；新普通请求等待最新控制队列尾。

单次控制默认预算 60 秒，普通请求等待缓存变更队列默认预算 65 秒。纯预取最多等待 2 秒，该等待独立于模型流空闲计时。pause/stop 返回未知时只告警，同一会话继续携带 Hint。compact 结果未知，或等待期满时仍有缓存变更排队或执行，默认隔离旧缓存身份。当前请求和后续对话用完整历史进行无 Hint 推理。旧身份下尚未派发的控制会取消，已派发的操作可由后端继续处理。

屏障等待的是控制请求结果。草稿编辑可提前触发预取，实际提前量取决于用户行为和组件时序。

明确失败的resume经过1秒冷却可再触发，含屏障已允许数据开始之后才返回的失败。未知预取不盲目重发。后台purpose请求不推进普通状态。实际选定model传给控制，不取目录首项猜测。

## 卸载与恢复

插件lifetime signal取消解析、退避、fetch和排队发送，卸载后不再派发新的控制。已经到达后端的操作不能撤回。请求取消或客户端超时不是后端停止证明。

需要严格屏障的部署可配置 `agentHint.sessionControl.continueWithoutHint: false`。遇到 `ControlBarrierError` 时核对协调器的会话、动作与结果。默认降级会释放会话运行态，在当前插件实例内保留至多 4096 个隔离 ID。若需要隔离更多 ID，该实例暂停全部 Hint，普通推理继续。进程重启和其他 DSH 实例无法读取该状态。

## 后端仍需负责

- HTTP接受后的异步KV完成确认。
- 跨实例、重启与迁移后的版本隔离/fencing。
- Hint字段完整转发、会话块登记、实际offload/prefetch/evict与消费。
- KV与memcache正确性，以及固定负载下的质量/性能。

本插件修复客户端顺序和取消，不补造后端事务协议。更换backend要协调窗口、排空并新建会话。

## 本地验收

配置继承与热更新、工具多步闭环、系统指令、模型容量、真实BasicCompaction压力消费者、后台隔离、流错误与终止、取消、超时、队列与卸载回归及打包文档检查均属于本地验收。153实机与性能状态见[验证记录](../STANDARDIZATION.md)，不能沿用历史版本结果。
