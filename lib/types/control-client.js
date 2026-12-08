/** Bounded advisory control transport. HTTP acceptance is not KV completion. */
import { encodeHint } from "./header-protocol.js";
import { attributionHeaders } from '@deepseek-ai/dsh-llm';
export const DEFAULT_CONTROL_TIMEOUT_MS = 60_000;
export const DEFAULT_CONTROL_RETRIES = 1;
async function abortable(promise, signal) {
    // The operation may synchronously abort while constructing its promise.
    if (signal.aborted) {
        void promise.catch(() => undefined);
        throw signal.reason;
    }
    let abort;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
                abort = () => reject(signal.reason);
                signal.addEventListener('abort', abort, { once: true });
            })]);
    }
    finally {
        if (abort !== undefined)
            signal.removeEventListener('abort', abort);
    }
}
async function sleep(ms, signal) {
    if (signal?.aborted)
        return;
    await new Promise(resolve => {
        const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener('abort', finish, { once: true });
    });
}
export class SessionControlClient {
    options;
    constructor(options) {
        this.options = options;
    }
    /** No automatic retry of mutating verbs or ambiguous network outcomes. */
    async send(verb, sessionId, model, signal, canSend = () => true, headerHint) {
        const cancelled = () => ({ status: 'cancelled', dispatched: false });
        if (verb === 'start') {
            if (signal?.aborted || !canSend())
                return cancelled();
            this.options.warn?.('llm-agent-hint: start must ride an ordinary request');
            return { status: 'failed', retryable: false };
        }
        const hint = { session_id: sessionId, session_control: { type: verb } };
        const facts = { plane: 'control', transport: 'chat', model: model ?? this.options.model, hint, header: headerHint };
        let observation = this.options.trace?.begin(facts, 'prepared');
        const cancel = () => { observation?.finish('cancelled', { dispatched: false }); return cancelled(); };
        if (signal?.aborted || !canSend())
            return cancel();
        const timeout = AbortSignal.timeout(this.options.timeoutMs);
        const deadline = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
        let connection;
        try {
            const resolving = this.options.resolveConnection === undefined
                ? this.options.resolveApiKey().then(apiKey => ({ endpoint: this.options.endpoint, apiKey }))
                : this.options.resolveConnection();
            connection = await abortable(resolving, deadline);
        }
        catch (error) {
            if (signal?.aborted)
                return cancel();
            observation?.finish('not-dispatched', { dispatched: false });
            this.options.warn?.('llm-agent-hint: control connection resolution failed', error);
            return { status: 'failed', retryable: false };
        }
        if (signal?.aborted || !canSend())
            return cancel();
        const body = JSON.stringify({ model: model ?? this.options.model, messages: [], stream: false,
            ...headerHint ? {} : { agent_hint: hint } });
        const encoded = headerHint && encodeHint(headerHint);
        let previousFailure = { status: 'failed', retryable: false };
        for (let attempt = 0;; attempt++) {
            if (signal?.aborted || !canSend())
                return cancel();
            if (deadline.aborted) {
                observation?.finish('not-dispatched', { dispatched: false });
                return previousFailure;
            }
            if (attempt > 0)
                observation = this.options.trace?.begin({ ...facts,
                    ...observation?.requestId === undefined ? {} : { requestId: observation.requestId }, attempt: attempt + 1 }, 'prepared');
            const result = await this.attempt(body, encoded, verb, connection, deadline, signal, observation);
            if (result.status !== 'accepted')
                this.options.warn?.(`llm-agent-hint: session_control ${verb} for ${sessionId}: ${result.status}`
                    + ('httpStatus' in result ? ` HTTP ${result.httpStatus}` : ''));
            // A 5xx/timeout on a mutating request cannot prove it did not execute.
            // Only prefetch retries explicit transient HTTP rejections.
            if (verb !== 'resume' || result.status !== 'failed' || !result.retryable
                || attempt >= this.options.retries)
                return result;
            previousFailure = result;
            await sleep(200, deadline);
        }
    }
    async attempt(body, encoded, verb, connection, deadline, signal, observation) {
        let httpStatus;
        try {
            const key = connection.apiKey;
            const header = connection.authHeader ?? 'authorization';
            observation?.dispatch();
            const response = await abortable(fetch(connection.endpoint, {
                method: 'POST', redirect: 'error',
                headers: { ...key === undefined ? {} : { [header]: header === 'authorization' ? `Bearer ${key}` : key },
                    'content-type': 'application/json', ...attributionHeaders(), ...encoded ? { 'x-agent-hint': encoded } : {} },
                body, signal: deadline,
            }), deadline);
            httpStatus = response.status;
            if (!response.ok) {
                const transient = response.status === 408 || response.status === 429 || response.status >= 500;
                observation?.finish(verb !== 'resume' && transient ? 'unknown' : 'rejected', { httpStatus, dispatched: true });
                if (response.body)
                    await abortable(response.body.cancel(), deadline).catch(() => undefined);
                if (verb !== 'resume' && transient)
                    return { status: 'unknown' };
                return { status: 'failed', retryable: transient, httpStatus: response.status };
            }
            // Drain before returning; interrupted bodies retain an unknown outcome.
            await abortable(response.arrayBuffer(), deadline);
            observation?.finish('accepted', { httpStatus, dispatched: true });
            return { status: 'accepted', httpStatus: response.status };
        }
        catch {
            observation?.finish(signal?.aborted ? 'cancelled' : 'unknown', {
                dispatched: true, ...httpStatus === undefined ? {} : { httpStatus }
            });
            return signal?.aborted ? { status: 'cancelled', dispatched: true } : { status: 'unknown' };
        }
    }
}
