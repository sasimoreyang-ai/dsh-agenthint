/** Chat Completions transport with lossless roles, bounded streams and session leases. */
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, PreparedAdapterCall, StreamChunk, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm';
import type { DeepSeekConnectionOptions } from '@deepseek-ai/dsh-llm-deepseek';
import { HeaderProtocol } from './header-protocol.ts';
import type { AgentHintWire } from './types.ts';
import type { LifecycleBridge } from './lifecycle-bridge.ts';
import type { HintTrace } from './trace.ts';
export interface ChatConnectionOptions {
    baseURL: string;
    maxTokens?: number;
    models?: DeepSeekConnectionOptions['models'];
    defaultContextWindow?: number;
    defaults?: DeepSeekConnectionOptions['defaults'];
    streamIdleTimeoutMs?: number;
    retryPolicy?: ResolvedRetryPolicy;
}
export interface ChatRequestFacts {
    sessionId: string | undefined;
    /**
     * Declared request purpose, or `undefined` for an ordinary conversation request.
     * DSH 0.2.2 made purposes an open, declaration-merged key set
     * (`GenerateOptions<Purpose extends string>`), so a forwarding adapter must treat
     * this as a plain string rather than the old `'compaction' | 'session-title'` union.
     */
    purpose: string | undefined;
    model: string;
    signal: AbortSignal;
}
/**
 * One degraded path the adapter took instead of failing the turn.
 *
 * `kind` names the optional capability that was dropped; `detail` is a short,
 * content-free description suitable for a log line or a metric label.
 */
export interface ChatDegradation {
    kind: 'stream-event' | 'stream-tail' | 'stream-truncated' | 'hint-unavailable' | 'control-unavailable';
    detail: string;
}
export interface ChatAdapterDependencies<C extends ChatConnectionOptions = ChatConnectionOptions> {
    options(): C;
    providerName?: string;
    /** Authentication must resolve from this exact connection, never current options(). */
    resolveAuth(connection: C): Promise<{
        headers: Record<string, string>;
    }>;
    protocol?: HeaderProtocol | undefined;
    prepareHint?(request: ChatRequestFacts): AgentHintWire | undefined | Promise<AgentHintWire | undefined>;
    onAccepted?(request: ChatRequestFacts): void;
    bridge?: LifecycleBridge;
    /** Plugin lifetime, including when lifecycle controls are disabled. */
    signal?: AbortSignal;
    trace?: HintTrace;
    /**
     * Called whenever the adapter chose to degrade instead of failing. Every AgentHint
     * capability is optional by design, so these reports are the only evidence that a
     * fallback happened. Implementations must stay cheap and must never throw.
     */
    onDegrade?(degradation: ChatDegradation): void;
    /** Kept for consumers constructing this adapter directly. */
    discoverModels?(provider: string): readonly LlmModelInfo[] | Promise<readonly LlmModelInfo[]>;
}
/** Shared by data and control planes; a /v1 root is never duplicated. */
export declare function chatCompletionsURL(baseURL: string): string;
export declare class ChatCompletionsAdapter<C extends ChatConnectionOptions = ChatConnectionOptions> extends LlmAdapter {
    private readonly dependencies;
    constructor(dependencies: ChatAdapterDependencies<C>);
    providerInfo(provider: string): {
        id: string;
        name: string;
    };
    providerRetryPolicy(_provider: string): ResolvedRetryPolicy;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>;
    /** Report one degraded path; reporting itself must never fail the turn. */
    private degrade;
    private generate;
    private request;
}
