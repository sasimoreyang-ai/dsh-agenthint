/** Keep the session's mutation exclusion lease for the entire model stream. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { DeepSeekAdapter } from '@deepseek-ai/dsh-llm-deepseek'
import type { DeepSeekAdapterOptions, DeepSeekConnectionOptions } from '@deepseek-ai/dsh-llm-deepseek'
import type { GenerateOptions, StreamChunk, PreparedAdapterCall } from '@deepseek-ai/dsh-llm'
import type { LifecycleBridge } from './lifecycle-bridge.ts'

// rc.1 resolves auth before serializing Messages, then spreads these same
// headers after prepareExtensions. Each iterator owns a separate header object.
export const messagesHeaders = new AsyncLocalStorage<{ headers?: Record<string, string> }>()

export class AgentHintAdapter<C extends DeepSeekConnectionOptions> extends DeepSeekAdapter<C> {
  constructor(dependencies: DeepSeekAdapterOptions<C>, private readonly bridge?: LifecycleBridge, private readonly lifetime?: AbortSignal, private readonly useHeader = false) { super(dependencies) }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const prepared = await super.prepareCall(provider, model, signal)
    // `PreparedAdapterCall.stream` is not purpose-generic, while this adapter accepts any
    // declared purpose; the concrete DeepSeek signature does accept `GenerateOptions<string>`.
    return { model: prepared.model, stream: options => this.leased(options, scoped => prepared.stream(scoped as GenerateOptions)) }
  }
  override async *stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    yield* this.leased(options, scoped => super.stream(scoped))
  }
  private async *leased(options: GenerateOptions<string>, stream: (options: GenerateOptions<string>) => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    const bridge = this.bridge
    const signals = [options.signal, bridge?.signal, this.lifetime].filter((value): value is AbortSignal => value !== undefined)
    const signal = signals.length ? AbortSignal.any(signals) : undefined
    signal?.throwIfAborted()
    const release = options.purpose === undefined ? await bridge?.beginOrdinary(options.sessionId, options.model, signal) : undefined
    try {
      const source = stream({ ...options, signal })
      if (!this.useHeader) { yield* source; return }
      const scope = {}
      const iterator = source[Symbol.asyncIterator]()
      try {
        while (true) {
          const result = await messagesHeaders.run(scope, () => iterator.next())
          if (result.done) return
          yield result.value
        }
      } finally { await messagesHeaders.run(scope, () => iterator.return?.()) }
    } finally { release?.() }
  }
}
