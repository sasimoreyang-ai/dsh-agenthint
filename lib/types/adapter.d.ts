/** Keep the session's mutation exclusion lease for the entire model stream. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DeepSeekAdapter } from '@deepseek-ai/dsh-llm-deepseek';
import type { DeepSeekAdapterOptions, DeepSeekConnectionOptions } from '@deepseek-ai/dsh-llm-deepseek';
import type { GenerateOptions, StreamChunk, PreparedAdapterCall } from '@deepseek-ai/dsh-llm';
import type { LifecycleBridge } from './lifecycle-bridge.ts';
export declare const messagesHeaders: AsyncLocalStorage<{
    headers?: Record<string, string>;
}>;
export declare class AgentHintAdapter<C extends DeepSeekConnectionOptions> extends DeepSeekAdapter<C> {
    private readonly bridge?;
    private readonly lifetime?;
    private readonly useHeader;
    constructor(dependencies: DeepSeekAdapterOptions<C>, bridge?: LifecycleBridge | undefined, lifetime?: AbortSignal | undefined, useHeader?: boolean);
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
    stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>;
    private leased;
}
