/** Keep the session's mutation exclusion lease for the entire model stream. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DeepSeekAdapter } from '@deepseek-ai/dsh-llm-deepseek';
// rc.1 resolves auth before serializing Messages, then spreads these same
// headers after prepareExtensions. Each iterator owns a separate header object.
export const messagesHeaders = new AsyncLocalStorage();
export class AgentHintAdapter extends DeepSeekAdapter {
    bridge;
    lifetime;
    useHeader;
    constructor(dependencies, bridge, lifetime, useHeader = false) {
        super(dependencies);
        this.bridge = bridge;
        this.lifetime = lifetime;
        this.useHeader = useHeader;
    }
    async prepareCall(provider, model, signal) {
        const prepared = await super.prepareCall(provider, model, signal);
        // `PreparedAdapterCall.stream` is not purpose-generic, while this adapter accepts any
        // declared purpose; the concrete DeepSeek signature does accept `GenerateOptions<string>`.
        return { model: prepared.model, stream: options => this.leased(options, scoped => prepared.stream(scoped)) };
    }
    async *stream(options) {
        yield* this.leased(options, scoped => super.stream(scoped));
    }
    async *leased(options, stream) {
        const bridge = this.bridge;
        const signals = [options.signal, bridge?.signal, this.lifetime].filter((value) => value !== undefined);
        const signal = signals.length ? AbortSignal.any(signals) : undefined;
        signal?.throwIfAborted();
        const release = options.purpose === undefined ? await bridge?.beginOrdinary(options.sessionId, options.model, signal) : undefined;
        try {
            const source = stream({ ...options, signal });
            if (!this.useHeader) {
                yield* source;
                return;
            }
            const scope = {};
            const iterator = source[Symbol.asyncIterator]();
            try {
                while (true) {
                    const result = await messagesHeaders.run(scope, () => iterator.next());
                    if (result.done)
                        return;
                    yield result.value;
                }
            }
            finally {
                await messagesHeaders.run(scope, () => iterator.return?.());
            }
        }
        finally {
            release?.();
        }
    }
}
