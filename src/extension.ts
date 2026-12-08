/**
 * The data-plane half of the `agent_hint` feature: a `prepareExtensions`
 * implementation for the DeepSeek Messages adapter that injects the
 * `agent_hint` field into ordinary requests of the `deepseek-agent-hint`
 * route. The registered adapter holds a full-stream mutation exclusion lease.
 * Standalone extension callers get a bounded preparation barrier. Quarantined
 * cache identities are omitted when the bridge permits unhinted requests.
 * `noteOrdinaryRequest` rides the extension `accept` transaction, so only a
 * request the endpoint actually accepted advances the `start` bookkeeping.
 *
 * @module dsh-llm-agent-hint/extension
 */

import type {
  DeepSeekLlmApiExtensionRequest,
  PreparedDeepSeekLlmApiExtensions,
} from '@deepseek-ai/dsh-deepseek-llm-api-extensions'
import { HeaderProtocol, encodeHint } from './header-protocol.ts'
import { messagesHeaders } from './adapter.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { buildAgentHint } from './agent-hint.ts'
import type { LifecycleBridge } from './lifecycle-bridge.ts'
import type { AgentHintCacheControl } from './types.ts'
import type { HintTrace } from './trace.ts'

/** Request-local dependencies for {@link agentHintPrepareExtensions}. */
export interface AgentHintExtensionOptions {
  /** The registry chain this route still composes with (usually the global `deepseekLlmApiExtensions` service). */
  chained: (request: DeepSeekLlmApiExtensionRequest) => Promise<PreparedDeepSeekLlmApiExtensions>
  /** Lifecycle control plane; omission suppresses the automatic `start` declaration. */
  bridge?: LifecycleBridge | undefined
  protocol?: HeaderProtocol | undefined
  /** The adapter has already acquired a full-stream lease and performed the barrier. */
  streamLease?: boolean
  /** Static coordinator cache policy copied verbatim into every hint. */
  cacheControl?: AgentHintCacheControl | undefined
  trace?: HintTrace
}

/**
 * Build the route's `prepareExtensions`: barrier, hint construction, and
 * chained field preparation, with `start` bookkeeping committed on accept.
 * @param options - the chain to compose with and the optional control plane.
 * @returns a `prepareExtensions` implementation for `DeepSeekAdapterOptions`.
 */
export function agentHintPrepareExtensions(
  options: AgentHintExtensionOptions,
): (request: DeepSeekLlmApiExtensionRequest) => Promise<PreparedDeepSeekLlmApiExtensions> {
  return async (request) => {
    const sessionId = request.sessionId === undefined ? undefined : SessionId(request.sessionId)
    const model = typeof request.body['model'] === 'string' ? request.body['model'] : 'default'
    const bridge = options.bridge
    if (bridge !== undefined && request.purpose === undefined && !options.streamLease) {
      bridge.ensureResume(sessionId, model)
      await bridge.awaitPendingOp(sessionId, request.signal)
    }
    const base = await options.chained(request)
    const facts = bridge?.facts(sessionId) ?? {
      // Without a control plane there is no `firstOrdinarySent` tracking, so
      // every request would re-declare `start`; suppress the verb instead.
      seeded: false,
      firstOrdinarySent: true,
      parentSessionId: undefined,
    }
    const omitHint = bridge?.shouldOmitHint(sessionId) === true
    const hint = omitHint ? undefined : buildAgentHint({
      sessionId: request.sessionId,
      purpose: request.purpose,
      parentSessionId: facts.parentSessionId === undefined ? undefined : String(facts.parentSessionId),
      cacheControl: options.cacheControl,
      seeded: facts.seeded,
      firstOrdinarySent: facts.firstOrdinarySent,
    })
    // The host registry offers one joint accept callback. Drop the whole
    // batch on collision so that it can never accept a field we removed.
    const keepBase = !Object.hasOwn(base.fields, 'agent_hint') || (!options.protocol && !omitHint && hint === undefined)
    const protocol = options.protocol
    const fields = { ...keepBase ? base.fields : {}, ...protocol || hint === undefined ? {} : { agent_hint: hint } }
    const headers = messagesHeaders.getStore()?.headers
    // A retry prepares its own header from the actual serialized message array.
    // Consume it on the next spread so subsequent Files API calls cannot inherit it.
    if (headers) delete headers['x-agent-hint']
    const prepared = headers && hint ? protocol?.ordinary(hint, request.body) : undefined
    if (headers && prepared) {
      const value = encodeHint(prepared.hint)
      Object.defineProperty(headers, 'x-agent-hint', { enumerable: true, configurable: true,
        get() { delete headers['x-agent-hint']; return value } })
    }
    // The official Messages hook proves preparation and post-2xx acceptance,
    // but does not expose actual dispatch, HTTP status, or failed attempts.
    const sentHint = hint && (!protocol || prepared) ? hint : undefined
    const observation = sentHint === undefined ? undefined : options.trace?.begin({
      plane: 'data', transport: 'messages', model, hint: sentHint, header: prepared?.hint }, 'prepared')
    return {
      fields,
      async accept() {
        prepared?.accept()
        observation?.finish('accepted')
        if (keepBase) await base.accept()
        if (bridge !== undefined && sentHint !== undefined) bridge.noteOrdinaryRequest(sessionId, model)
      },
    }
  }
}
