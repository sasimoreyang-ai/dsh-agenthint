/** Chat Completions transport with lossless roles, bounded streams and session leases. */
import { attributionHeaders, LlmAdapter, LlmError, ReasoningEffortId, ToolCallId,
  ProviderRequestId, isContextWindowExceededError, isQuotaExceededError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, GenerateOptions, LlmModelInfo, LlmResolvedModelInfo,
  PreparedAdapterCall, StreamChunk, TokenUsage, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import { catalogModelInfo, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, DEFAULT_STREAM_IDLE_TIMEOUT_MS } from '@deepseek-ai/dsh-llm-deepseek'
import type { DeepSeekConnectionOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { HeaderProtocol, encodeHint } from './header-protocol.ts'
import type { AgentHintWire } from './types.ts'
import { ControlBarrierError } from './lifecycle-bridge.ts'
import type { LifecycleBridge } from './lifecycle-bridge.ts'
import type { HintTrace, HintTraceAttempt } from './trace.ts'

export interface ChatConnectionOptions {
  baseURL: string
  maxTokens?: number
  models?: DeepSeekConnectionOptions['models']
  defaultContextWindow?: number
  defaults?: DeepSeekConnectionOptions['defaults']
  streamIdleTimeoutMs?: number
  retryPolicy?: ResolvedRetryPolicy
}
export interface ChatRequestFacts {
  sessionId: string | undefined
  /**
   * Declared request purpose, or `undefined` for an ordinary conversation request.
   * DSH 0.2.2 made purposes an open, declaration-merged key set
   * (`GenerateOptions<Purpose extends string>`), so a forwarding adapter must treat
   * this as a plain string rather than the old `'compaction' | 'session-title'` union.
   */
  purpose: string | undefined
  model: string
  signal: AbortSignal
}
/**
 * One degraded path the adapter took instead of failing the turn.
 *
 * `kind` names the optional capability that was dropped; `detail` is a short,
 * content-free description suitable for a log line or a metric label.
 */
export interface ChatDegradation {
  kind: 'stream-event' | 'stream-tail' | 'stream-truncated' | 'hint-unavailable' | 'control-unavailable'
  detail: string
}
export interface ChatAdapterDependencies<C extends ChatConnectionOptions = ChatConnectionOptions> {
  options(): C
  providerName?: string
  /** Authentication must resolve from this exact connection, never current options(). */
  resolveAuth(connection: C): Promise<{ headers: Record<string, string> }>
  protocol?: HeaderProtocol | undefined
  prepareHint?(request: ChatRequestFacts): AgentHintWire | undefined | Promise<AgentHintWire | undefined>
  onAccepted?(request: ChatRequestFacts): void
  bridge?: LifecycleBridge
  /** Plugin lifetime, including when lifecycle controls are disabled. */
  signal?: AbortSignal
  trace?: HintTrace
  /**
   * Called whenever the adapter chose to degrade instead of failing. Every AgentHint
   * capability is optional by design, so these reports are the only evidence that a
   * fallback happened. Implementations must stay cheap and must never throw.
   */
  onDegrade?(degradation: ChatDegradation): void
  /** Kept for consumers constructing this adapter directly. */
  discoverModels?(provider: string): readonly LlmModelInfo[] | Promise<readonly LlmModelInfo[]>
}
interface ChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: string
  tool_call_id?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  reasoning_content?: string
}
const malformed = (message: string) => new LlmError(`chat/completions: ${message}`, 'MALFORMED_RESPONSE')
function record(value: unknown): Record<string, any> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw malformed('expected an object')
  return value as Record<string, any>
}
function requestText(blocks: readonly ContentBlock[], role: string): string {
  const text: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') text.push(block.text)
    else if (role === 'assistant' && (block.type === 'tool-call' || block.type === 'reasoning')) continue
    // Current tool schemas are sent in full. These historical activation markers
    // are intentionally projected away for a route without native tool updates.
    else if (role === 'developer' && (block.type === 'tool-addition' || block.type === 'tool-removal')) continue
    // Unsupported content (images, files) is dropped rather than fatal: the remaining
    // text is still a valid request, and refusing would cost the whole turn.
    else continue
  }
  return text.join('\n')
}
function toChatMessage(message: GenerateOptions<string>['messages'][number]): ChatMessage | undefined {
  const role = message.role
  // An unknown role is one unusable message, not an unusable request.
  if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) return undefined
  const blocks = typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
  const content = requestText(blocks, role)
  if (role === 'developer' && blocks.length > 0 && blocks.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')) return undefined
  const result: ChatMessage = { role, content }
  if (role === 'tool') {
    // A tool result without its id cannot be paired; drop it instead of the turn.
    if (!('toolCallId' in message) || typeof message.toolCallId !== 'string' || !message.toolCallId) return undefined
    result.tool_call_id = message.toolCallId
  }
  if (role === 'assistant') {
    const calls = blocks.filter(b => b.type === 'tool-call')
    if (calls.length) result.tool_calls = calls.map(call => ({ id: String(call.id), type: 'function', function: { name: call.name, arguments: call.arguments } }))
    const reasoning = blocks.filter(b => b.type === 'reasoning').map(b => b.text).join('\n')
    if (reasoning) result.reasoning_content = reasoning
  }
  return result
}
/** Shared by data and control planes; a /v1 root is never duplicated. */
export function chatCompletionsURL(baseURL: string): string {
  const root = baseURL.replace(/\/+$/, '')
  return `${root.endsWith('/v1') ? root : `${root}/v1`}/chat/completions`
}
function modelInfo(connection: ChatConnectionOptions, provider: string, model: string): LlmResolvedModelInfo {
  const configured = connection.models?.find(entry => entry.id === model)
  const off = connection.defaults?.thinking === 'disabled'
  const levels = off ? ['off'] : ['off', 'low', 'high', 'max']
  return {
    ...catalogModelInfo(provider, configured ?? { id: model }),
    // This transport deliberately rejects native images/files; do not advertise them.
    inputModalities: ['text'],
    context: { contextWindow: configured?.contextWindow ?? connection.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW },
    defaultMaxTokens: configured?.maxTokens ?? connection.maxTokens ?? DEFAULT_MAX_TOKENS,
    reasoning: { efforts: levels.map(level => ({ id: ReasoningEffortId(level), name: level })),
      defaultEffort: ReasoningEffortId(off ? 'off' : connection.defaults?.reasoningEffort ?? 'high') },
  }
}
function buildBody(options: GenerateOptions<string>, connection: ChatConnectionOptions, hint: AgentHintWire | undefined) {
  const info = modelInfo(connection, options.provider, options.model)
  const requestedEffort = String(options.reasoningEffort ?? info.reasoning!.defaultEffort)
  // A stale effort (saved session, changed model) falls back to the default instead of
  // failing the request.
  const supported = info.reasoning!.efforts.some(e => String(e.id) === requestedEffort)
  const appliedEffort = supported ? requestedEffort : String(info.reasoning!.defaultEffort)
  const messages = options.messages.map(toChatMessage).filter((m): m is ChatMessage => m !== undefined)
  if (options.system) messages.unshift({ role: 'system', content: options.system })
  return { model: options.model, messages, stream: true, stream_options: { include_usage: true },
    max_tokens: options.maxTokens ?? info.defaultMaxTokens,
    reasoning_effort: appliedEffort === 'off' ? 'none' : appliedEffort,
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...!options.stop?.length ? {} : { stop: options.stop },
    ...!options.tools?.length ? {} : { tools: options.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } })) },
    ...hint === undefined ? {} : { agent_hint: hint } }
}
function providerError(raw: unknown, status?: number, headers?: Headers): LlmError {
  const envelope = raw !== null && typeof raw === 'object' ? raw as Record<string, any> : {}
  const error = envelope.error !== null && typeof envelope.error === 'object' ? envelope.error : envelope
  const message = typeof error.message === 'string' ? error.message : typeof envelope.detail === 'string' ? envelope.detail : `Chat request failed (${status ?? 'stream error'})`
  const detail = `${error.code ?? ''} ${error.type ?? ''} ${message}`
  const code = status === 401 || status === 403 ? 'AUTH' : status === 402 || isQuotaExceededError(detail) ? 'QUOTA'
    : status === 429 || error.type === 'rate_limit_error' ? 'RATE_LIMIT' : isContextWindowExceededError(detail) ? 'CONTEXT_WINDOW_EXCEEDED'
    : status === 408 || status === 504 ? 'TIMEOUT' : status === 400 || status === 413 ? 'INVALID_REQUEST'
    : status === undefined || status >= 500 ? 'SERVER' : `HTTP_${status}`
  const retry = headers?.get('retry-after')
  const delay = retry == null ? NaN : /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()
  const id = headers?.get('x-request-id') ?? headers?.get('request-id')
  return new LlmError(message, code, { ...status === undefined ? {} : { status },
    ...Number.isFinite(delay) && delay > 0 ? { providerRetryAfterMs: delay } : {},
    ...id ? { requestId: ProviderRequestId(id) } : {} })
}
/** Bound promises that do not themselves support AbortSignal (credential resolvers). */
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort: (() => void) | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true })
  })]) } finally { if (abort) signal.removeEventListener('abort', abort) }
}
/** SSE line state handles LF, CRLF, CR, chunk boundaries and multi-line data. */
async function* sseEvents(response: Response, signal: AbortSignal, activity: () => void): AsyncGenerator<Record<string, any> | 'done'> {
  if (!response.body) throw malformed('missing response body')
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = '', data: string[] = [], size = 0, eventName = ''
  const frame = () => { const value = { data: data.join('\n'), eventName }; data = []; size = 0; eventName = ''; return value }
  try {
    while (true) {
      const next = await abortable(reader.read(), signal)
      if (!next.done) activity()
      buffer += next.done ? decoder.decode() : decoder.decode(next.value, { stream: true })
      while (true) {
        const cut = buffer.search(/[\r\n]/)
        if (cut < 0 || (!next.done && buffer[cut] === '\r' && cut === buffer.length - 1)) break
        const line = buffer.slice(0, cut)
        buffer = buffer.slice(cut + (buffer[cut] === '\r' && buffer[cut + 1] === '\n' ? 2 : 1))
        if (!line) {
          const event = frame()
          if (!event.data) continue
          if (event.data.trim() === '[DONE]') { yield 'done'; return }
          let parsed: unknown
          try { parsed = JSON.parse(event.data) } catch { throw malformed('invalid SSE JSON') }
          const value = record(parsed)
          if (event.eventName === 'error' || value.error != null) throw providerError(value)
          yield value
        } else if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '')
          data.push(value); size += value.length
        } else if (line.startsWith('event:')) eventName = line.slice(6).trim()
        if (size > 4 * 1024 * 1024) throw malformed('SSE event exceeds 4 MiB')
      }
      if (buffer.length > 4 * 1024 * 1024) throw malformed('SSE line exceeds 4 MiB')
      if (next.done) break
    }
    // An unterminated data tail must never turn into a successful answer.
    if (data.length || buffer.trim()) throw malformed('unterminated SSE event')
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
}
/**
 * Map one provider terminal onto the three outcomes DSH understands.
 *
 * The wire vocabulary is not standardised: the same outcome arrives as `stop`,
 * `end_turn`, `stop_sequence` or `eos`, and truncation as `length` or `max_tokens`,
 * depending on the backend and the proxy in between. Only genuinely different
 * outcomes keep their own kind — a refusal is still a refusal.
 *
 * An unrecognised label closes the turn as `stop`: by the time a terminal arrives the
 * answer has already been streamed, so failing here would retract a complete reply
 * over a word we merely did not know.
 */
function finishOf(raw: unknown): FinishReason {
  if (raw === 'stop' || raw === 'end_turn' || raw === 'stop_sequence' || raw === 'eos') return { kind: 'stop' }
  if (raw === 'tool_calls' || raw === 'function_call' || raw === 'tool_use') return { kind: 'tool-calls' }
  if (raw === 'length' || raw === 'max_tokens') return { kind: 'max-tokens' }
  if (raw === 'content_filter') throw new LlmError('Provider refused the response', 'REFUSAL')
  return { kind: 'stop' }
}
/** Keep complete measurements and omit optional counters the provider could not report consistently. */
function tokenUsage(value: unknown): TokenUsage | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, any>
  const count = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
  const input = count(raw.prompt_tokens), output = count(raw.completion_tokens)
  if (input === undefined || output === undefined) return undefined
  const reportedCached = count(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens)
  const cached = reportedCached !== undefined && reportedCached <= input ? reportedCached : 0
  const total = count(raw.total_tokens), reasoning = count(raw.completion_tokens_details?.reasoning_tokens)
  return { inputTokens: input - cached, outputTokens: output, ...cached ? { cacheReadTokens: cached } : {},
    ...total !== undefined && total === input + output ? { totalTokens: total } : {},
    ...reasoning !== undefined && reasoning <= output ? { reasoningTokens: reasoning } : {} }
}
async function* translate(events: AsyncIterable<Record<string, any> | 'done'>, signal: AbortSignal | undefined,
  onDegrade?: (degradation: ChatDegradation) => void): AsyncGenerator<StreamChunk> {
  /**
   * Everything AgentHint adds is optional, so an unusable event must never cost the
   * turn: report it, drop the event, and keep reading. This is the difference between
   * a backend quirk and a broken conversation.
   */
  let tailDetail: string | undefined
  const degrade = (kind: ChatDegradation['kind'], detail: string): void => {
    if (tailDetail === undefined) tailDetail = detail
    try { onDegrade?.({ kind, detail }) } catch { /* a reporter must never fail the turn */ }
  }
  let textIndex: number | undefined, reasoningIndex: number | undefined, index = 0
  let text = '', reasoningText = ''
  let reason: FinishReason | undefined, usage: TokenUsage | undefined
  const calls = new Map<number, { index: number; id: string; name: string; arguments: string;
    emittedArguments: number; emittedName: string | undefined; emittedId: string | undefined }>()
  let streamFault: unknown
  // A cut connection or a structurally broken tail is a worse answer, not a failed
  // turn: block state lives here, so this is the only place that can still close the
  // blocks that already reached the caller.
  try {
    for await (const event of events) {

      if (event === 'done') break
      if (event.usage != null) {
        usage = tokenUsage(event.usage) ?? usage
      }
      if (event.choices === undefined && event.usage === undefined) { degrade('stream-event', 'event without choices or usage'); continue }
      if (event.choices !== undefined && !Array.isArray(event.choices)) { degrade('stream-event', 'choices was not an array'); continue }
      if (event.choices?.length > 1) degrade('stream-event', 'multiple choices collapsed to the first')
      for (const raw of event.choices ?? []) {
        const choice = record(raw), delta = record(choice.delta ?? {})
        const reasoning = delta.reasoning_content ?? delta.reasoning
        if (reason !== undefined && (delta.content || reasoning || delta.tool_calls?.length)) { degrade('stream-event', 'content after the finish reason'); continue }
        if (reasoning != null && typeof reasoning !== 'string') { degrade('stream-event', 'non-string reasoning delta'); continue }
        if (reasoning) {
          if (reasoningIndex === undefined) { reasoningIndex = index++; yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' } }
          reasoningText += reasoning
          yield { type: 'reasoning-delta', index: reasoningIndex, text: reasoning }
        }
        if (delta.content != null && typeof delta.content !== 'string') { degrade('stream-event', 'non-string text delta'); continue }
        if (delta.content) {
          if (textIndex === undefined) { textIndex = index++; yield { type: 'block-start', index: textIndex, blockType: 'text' } }
          text += delta.content
          yield { type: 'text-delta', index: textIndex, text: delta.content }
        }
        if (delta.tool_calls != null) {
          if (!Array.isArray(delta.tool_calls)) { degrade('stream-event', 'tool_calls was not an array'); continue }
          for (const rawCall of delta.tool_calls) {
            const call = record(rawCall)
            if (!Number.isSafeInteger(call.index) || call.index < 0) { degrade('stream-event', 'invalid tool index'); continue }
            let state = calls.get(call.index)
            if (!state) {
              state = { index: index++, id: '', name: '', arguments: '', emittedArguments: 0, emittedName: undefined, emittedId: undefined }
              calls.set(call.index, state)
              yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
            }
            if (call.id != null) { if (typeof call.id !== 'string') { degrade('stream-event', 'non-string tool id'); continue } if (call.id !== state.id) state.id += call.id }
            if (call.function !== undefined) {
              const fn = record(call.function)
              if (fn.name != null) { if (typeof fn.name !== 'string') { degrade('stream-event', 'non-string tool name'); continue } state.name += fn.name }
              if (fn.arguments !== undefined) { if (typeof fn.arguments !== 'string') { degrade('stream-event', 'non-string tool arguments'); continue } state.arguments += fn.arguments }
            }
            // Raw deltas are observable, not permission to execute a tool. The
            // stock loop dispatches only after a validated terminal outcome.
            // ToolCallId is required by DSH: hold fragments only until it exists.
            const argumentsDelta = state.arguments.slice(state.emittedArguments)
            const nameChanged = state.name !== '' && state.name !== state.emittedName
            if (state.id && (argumentsDelta || nameChanged || state.id !== state.emittedId)) {
              yield { type: 'tool-call-delta', index: state.index, id: ToolCallId(state.id),
                ...nameChanged ? { name: state.name } : {}, argumentsDelta }
              state.emittedArguments = state.arguments.length
              state.emittedName = state.name || undefined
              state.emittedId = state.id
            }
          }
        }
        if (choice.finish_reason != null) {
          if (reason !== undefined) degrade('stream-event', 'duplicate finish reason; kept the first')
          else reason = finishOf(choice.finish_reason)
        }
      }
    }
  } catch (error) {
    const aborted = signal?.aborted === true
    const recoverable = !(error instanceof LlmError)
      || error.code === 'MALFORMED_RESPONSE' || error.code === 'TRANSPORT' || error.code === 'TIMEOUT'
    if (aborted || !recoverable) throw error
    streamFault = error
    degrade('stream-truncated', error instanceof Error ? error.message : 'stream failed mid-flight')
  }
  // ---- terminal reconciliation: synthesise rather than fail ----
  if (streamFault !== undefined) {
    // Nothing usable arrived: this is a real failure and must stay one, or DSH loses
    // the chance to retry and the user gets an empty "truncated" answer.
    if (textIndex === undefined && reasoningIndex === undefined && calls.size === 0) throw streamFault
    // Something did arrive: everything delivered stays valid, so close as truncated.
    if (reason === undefined) reason = { kind: 'max-tokens' }
  } else if (!reason) {
    // A missing terminal cannot authorise a tool: synthesising tool-calls would run
    // a call the backend never confirmed.
    if (calls.size) throw malformed('tool calls without a confirmed terminal')
    degrade('stream-tail', 'stream ended without a finish reason')
    reason = { kind: 'stop' }
  }
  if (reason.kind === 'tool-calls' && !calls.size) {
    degrade('stream-tail', 'tool terminal without any tool call')
    reason = { kind: 'stop' }
  }
  // Tool calls are the stronger evidence only against a clean `stop`: a backend that
  // streams calls but labels the turn `stop` still asked for a tool. A truncated turn
  // stays truncated — `max-tokens` must survive, or DSH would dispatch a tool call the
  // backend never finished emitting.
  // A stop label beside tool calls is a contradiction, not permission to run them.
  if (calls.size && reason.kind === 'stop') throw malformed('tool calls under a stop terminal')
  const ids = new Set<string>()
  // A call we cannot execute is dropped, never fatal: the text already streamed is the
  // user's answer, and a truncated turn routinely leaves an unusable argument string.
  if (reason.kind === 'tool-calls') {
    // A duplicated identity means the backend cannot say which call is which, so no
    // call under that id may execute: guessing here would run a tool with the wrong
    // arguments. Every call sharing the id is dropped together.
    const seen = new Map<string, number>()
    for (const call of calls.values()) if (call.id) seen.set(call.id, (seen.get(call.id) ?? 0) + 1)
    for (const [key, call] of calls) {
      if (!call.id || !call.name) throw malformed('incomplete tool identity')
      if ((seen.get(call.id) ?? 0) > 1) throw malformed('duplicate tool identity')
      ids.add(call.id)
      if (!call.arguments) call.arguments = '{}'
      try { JSON.parse(call.arguments) } catch { throw malformed('incomplete tool arguments') }
    }
  }
  if (reason.kind === 'tool-calls' && !calls.size) reason = { kind: 'stop' }
  // The only outcome nothing can rescue: a turn that produced no answer at all. The
  // structural detail is kept so the failure still reads as a malformed stream rather
  // than a vague empty response.
  if (reason.kind === 'stop' && textIndex === undefined) {
    if (tailDetail !== undefined) throw malformed(tailDetail)
    throw new LlmError('Chat returned no answer', 'EMPTY_RESPONSE')
  }
  const completed: { index: number; block: ContentBlock }[] = []
  if (textIndex !== undefined) completed.push({ index: textIndex, block: { type: 'text', text } })
  if (reasoningIndex !== undefined) completed.push({ index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } })
  for (const call of calls.values()) {
    if (reason.kind === 'tool-calls' && call.arguments.length > call.emittedArguments) {
      yield { type: 'tool-call-delta', index: call.index, id: ToolCallId(call.id),
        argumentsDelta: call.arguments.slice(call.emittedArguments) }
    }
    // max-tokens closes the raw partial block without inventing its identity
    // or completing its JSON. DSH discards all tool blocks for this terminal.
    completed.push({ index: call.index, block: { type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: call.arguments } })
  }
  for (const { index, block } of completed.sort((a, b) => a.index - b.index)) yield { type: 'block-end', index, block }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason }
}
export class ChatCompletionsAdapter<C extends ChatConnectionOptions = ChatConnectionOptions> extends LlmAdapter {
  constructor(private readonly dependencies: ChatAdapterDependencies<C>) { super() }
  override providerInfo(provider: string) { return { id: provider, name: this.dependencies.providerName ?? 'DeepSeek (agent-hint)' } }
  override providerRetryPolicy(_provider: string) { return this.dependencies.options().retryPolicy ?? resolveRetryPolicy(undefined, 'agent-hint.retryPolicy') }
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const options = this.dependencies.options()
    const models = this.dependencies.discoverModels ? await this.dependencies.discoverModels(provider) : (options.models ?? []).map(m => catalogModelInfo(provider, m))
    return models.map(m => ({ ...m, inputModalities: ['text'] }))
  }
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted(); return modelInfo(this.dependencies.options(), provider, model)
  }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    signal?.throwIfAborted()
    const connection = this.dependencies.options()
    return { model: modelInfo(connection, provider, model), stream: options => this.generate(options, connection) }
  }
  override stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> { return this.generate(options, this.dependencies.options()) }
  /** Report one degraded path; reporting itself must never fail the turn. */
  private degrade(kind: ChatDegradation['kind'], detail: unknown): void {
    const text = detail instanceof Error ? detail.message : typeof detail === 'string' ? detail : 'unreported'
    try {
      this.dependencies.onDegrade?.({ kind, detail: text })
    } catch { /* a reporter must never fail the turn */ }
  }
  private async *generate(options: GenerateOptions<string>, connection: C): AsyncGenerator<StreamChunk> {
    const consumer = new AbortController(), bridge = this.dependencies.bridge
    const signals = [consumer.signal, options.signal, bridge?.signal, this.dependencies.signal].filter((v): v is AbortSignal => v !== undefined)
    const signal = AbortSignal.any(signals)
    let release: (() => void) | undefined
    let bare = false
    let watchdog: ReturnType<typeof idleWatchdog> | undefined
    try {
      signal.throwIfAborted()
      if (options.purpose === undefined) {
        // Lifecycle control is advisory. If the bridge cannot admit this request the
        // turn still has to run, so fall back to a bare chat request.
        try {
          release = await bridge?.beginOrdinary(options.sessionId, options.model, signal)
        } catch (error) {
          // The barrier is deliberate: continueWithoutHint already turns it into a
          // bare request when the operator asked for that. If it still reaches here the
          // configuration wants the session stopped, so it must not be swallowed.
          if (signal.aborted || (error instanceof ControlBarrierError)) throw error
          this.degrade('control-unavailable', error)
          bare = true
        }
      }
      watchdog = idleWatchdog(signal, connection.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS, 'CHAT_IDLE')
      const streamWatchdog = watchdog
      const iterator = this.request(options, connection, streamWatchdog.signal, () => streamWatchdog.pulse(), bare)
      try {
        while (true) {
          const next = await streamWatchdog.next(iterator)
          if (next.done) return
          yield next.value
        }
      } finally {
        consumer.abort()
        await iterator.return(undefined).catch(() => undefined)
      }
    } catch (error) {
      if (watchdog && timeoutOf(watchdog.signal, 'CHAT_IDLE')) throw new LlmError('Chat stream idle timeout', 'TIMEOUT', { cause: error })
      if (options.signal?.aborted || bridge?.signal.aborted || this.dependencies.signal?.aborted) throw new LlmError('Chat request aborted', 'ABORTED', { cause: error })
      if (error instanceof LlmError) throw error
      throw new LlmError('Chat transport failed', 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort()
      watchdog?.[Symbol.dispose]()
      release?.()
    }
  }
  private async *request(options: GenerateOptions<string>, connection: C, signal: AbortSignal, activity: () => void, bare = false): AsyncGenerator<StreamChunk> {
    signal.throwIfAborted()
    const facts: ChatRequestFacts = { sessionId: options.sessionId === undefined ? undefined : String(options.sessionId), purpose: options.purpose, model: options.model, signal }
    const bridge = this.dependencies.bridge
    let omitHint = bridge?.shouldOmitHint(options.sessionId) === true
    let observation: HintTraceAttempt | undefined
    let dispatched = false
    try {
      // Hint construction is advisory: a failure here must degrade to a bare chat
      // request, never fail the turn.
      let hint: AgentHintWire | undefined
      if (bare) omitHint = true
      if (!omitHint) {
        try {
          hint = await abortable(Promise.resolve(this.dependencies.prepareHint?.(facts)), signal)
        } catch (error) {
          if (signal.aborted) throw error
          omitHint = true
          this.degrade('hint-unavailable', error)
        }
      }
      const protocol = this.dependencies.protocol
      const body = buildBody(options, connection, protocol ? undefined : hint)
      const prepared = hint && protocol?.ordinary(hint, body)
      if (hint && protocol && !prepared) omitHint = true
      if (hint !== undefined && !omitHint) observation = this.dependencies.trace?.begin({
        plane: 'data', transport: 'chat', model: options.model, hint, header: prepared?.hint }, 'prepared')
      const auth = await abortable(this.dependencies.resolveAuth(connection), signal)
      signal.throwIfAborted()
      // Another turn can isolate this cache while credentials are resolving.
      if (!omitHint && bridge?.shouldOmitHint(options.sessionId)) {
        omitHint = true
        delete body.agent_hint
        observation?.finish('not-dispatched', { dispatched: false })
        observation = undefined
      }
      const payload = JSON.stringify(body)
      observation?.dispatch()
      dispatched = true
      const response = await fetch(chatCompletionsURL(connection.baseURL), { method: 'POST', redirect: 'error', signal,
        headers: { ...attributionHeaders(), 'content-type': 'application/json', accept: 'text/event-stream', ...auth.headers,
          ...!omitHint && prepared ? { 'x-agent-hint': encodeHint(prepared.hint) } : {} }, body: payload })
      observation?.finish(response.ok ? 'accepted' : 'rejected', { httpStatus: response.status, dispatched: true })
      try {
        if (!response.ok) {
          const text = await abortable(response.text(), signal)
          let raw: unknown; try { raw = JSON.parse(text) } catch { raw = undefined }
          throw providerError(raw, response.status, response.headers)
        }
        if (!omitHint) prepared?.accept()
        if (options.purpose === undefined && !omitHint) this.dependencies.onAccepted?.(facts)
        yield* translate(sseEvents(response, signal, activity), signal, degradation => this.degrade(degradation.kind, degradation.detail))
      } finally { await response.body?.cancel().catch(() => undefined) }
    } catch (error) {
      observation?.finish(!dispatched ? (signal.aborted ? 'cancelled' : 'not-dispatched')
        : signal.aborted ? 'cancelled' : 'unknown', { dispatched })
      throw error
    }
  }
}
