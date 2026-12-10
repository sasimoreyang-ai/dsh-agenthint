/**
 * Register the Chat or Messages route for MindIE-Motor. Ordinary requests
 * carry identity and scheduling metadata. Manage requests carry cache edits.
 * Body hints are the default for both ordinary and control requests.
 *
 * The endpoint and model catalog fall back to the sibling DeepSeek route, so an
 * operator using a compatible backend avoids duplicate configuration. Messages
 * uses the official pipeline; Chat owns its protocol mapping and model contract;
 * connection facts resolve per request. Credentials may inherit only for the
 * same endpoint. Prefetch is advisory. Unconfirmed compactions isolate
 * the old cache identity while ordinary requests can use the full history.
 * @module @deepseek-ai/dsh-llm-agent-hint
 */
import { assertUsableApiKey, LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import { catalogModelInfo } from '@deepseek-ai/dsh-llm-deepseek';
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id';
import { DEFAULT_WIRE_FORMAT, plainOptions, resolveAdapterOptions } from "./config.js";
import { HeaderProtocol, servingPosition } from "./header-protocol.js";
import { AgentHintAdapter, messagesHeaders } from "./adapter.js";
import { ChatCompletionsAdapter, chatCompletionsURL } from "./chat-adapter.js";
import { buildAgentHint } from "./agent-hint.js";
import { SessionId } from '@deepseek-ai/dsh-session';
import { readInheritedConnection, INHERIT_SOURCE_ID } from "./inherited-connection.js";
import { DEFAULT_CONTROL_RETRIES, DEFAULT_CONTROL_TIMEOUT_MS, SessionControlClient } from "./control-client.js";
import { agentHintPrepareExtensions } from "./extension.js";
import { DEFAULT_PENDING_OP_AWAIT_MS, LifecycleBridge } from "./lifecycle-bridge.js";
import { observeArchives } from "./archive-observer.js";
import { AgentHintSignals } from "./composing-service.js";
import { HintTrace } from "./trace.js";
import { createSessionTraceSink } from "./session-trace.js";
export { buildAgentHint } from "./agent-hint.js";
export { BASE_URL_ENV, Config, DEFAULT_BASE_URL, DEFAULT_PROVIDER, NO_INHERITED_CONNECTION, plainOptions, resolveAdapterOptions, resolveBaseURL, resolveModels } from "./config.js";
export { INHERIT_SOURCE_ID, readInheritedConnection } from "./inherited-connection.js";
export { DEFAULT_CONTROL_RETRIES, DEFAULT_CONTROL_TIMEOUT_MS, SessionControlClient } from "./control-client.js";
export { agentHintPrepareExtensions } from "./extension.js";
export { ControlBarrierError, COMPACTION_LINEAGE_WINDOW_MS, DEFAULT_PENDING_OP_AWAIT_MS, DEFAULT_QUARANTINE_TTL_MS, LifecycleBridge } from "./lifecycle-bridge.js";
export { HintTrace } from "./trace.js";
export { HINT_TRACE_RECORD_TYPE, createSessionTraceSink } from "./session-trace.js";
export const name = 'llm-agent-hint';
export const inject = ['llm'];
export function apply(ctx, config) {
    const lifetime = new AbortController();
    ctx.effect(() => () => lifetime.abort(), 'agent-hint: adapter lifetime');
    const provider = config.provider;
    const options = () => resolveAdapterOptions(plainOptions(config), launchEnvironmentOf(ctx), readInheritedConnection(ctx));
    options();
    const resolveApiKey = async (connection) => {
        const ref = connection.apiKeyEnv;
        if (ref === undefined)
            return undefined;
        const credentials = ctx.get('credentials');
        if (credentials !== undefined) {
            const hit = await credentials.resolve(ref);
            if (hit !== undefined)
                return assertUsableApiKey(hit.value, 'llm-agent-hint', ref);
        }
        else {
            const ambient = launchEnvironmentOf(ctx).get(ref);
            if (ambient !== undefined && ambient.value.length > 0)
                return assertUsableApiKey(ambient.value, 'llm-agent-hint', ref);
        }
        // An unauthenticated local coordinator may coexist with the stock route's
        // default, unused DEEPSEEK_API_KEY reference. Explicit plugin refs are strict.
        if (connection.credentialInherited)
            return undefined;
        throw new LlmError(`llm-agent-hint: no API key for provider route "${provider}"; store ${ref} through the credentials`
            + ` service (the web Models page writes it), or export ${ref} in the launching environment`, 'MISSING_CREDENTIAL');
    };
    const hintEnabled = config.agentHint?.enabled !== false;
    const sessionControl = config.agentHint?.sessionControl;
    const controlEnabled = hintEnabled && sessionControl?.enabled !== false;
    const traceConfig = config.agentHint?.trace;
    const traceEnabled = traceConfig?.enabled !== false;
    const traceMaxRecords = traceConfig?.maxRecords ?? 2000;
    // Live Session lookup for the durable trace writer, resolved per call so a
    // host without the store, or one that loads later, degrades to stdout
    // instead of failing.
    const liveSession = (sessionId) => {
        if (sessionId.length === 0)
            return undefined;
        const sessions = ctx.get('sessions');
        return sessions === undefined ? undefined : sessions.get(SessionId(sessionId));
    };
    const wireFormat = config.agentHint?.wireFormat ?? DEFAULT_WIRE_FORMAT;
    const protocol = hintEnabled && wireFormat !== 'body'
        ? new HeaderProtocol(liveSession, config.agentHint?.priority !== 'omit', config.agentHint?.cachePolicy !== 'omit', wireFormat)
        : undefined;
    if (protocol) {
        ctx.on('session/created', session => protocol.created(session), { global: true });
        ctx.on('session/event', (session, event) => protocol.event(session, event), { global: true });
        ctx.inject(['sessionProjections'], async (scope) => {
            const handle = await scope.sessionProjections.register(servingPosition);
            protocol.readPosition = session => handle.stateOf(session);
            scope.effect(() => () => { delete protocol.readPosition; }, 'agent-hint: scheduling projection');
        });
    }
    const writeSessionRecord = traceEnabled && traceConfig?.writeToSession !== false
        ? createSessionTraceSink({ resolveSession: liveSession, maxRecords: traceMaxRecords,
            warn: message => ctx.logger.warn(message) })
        : undefined;
    const trace = new HintTrace({ enabled: traceEnabled,
        maxRecords: traceMaxRecords,
        // Stock Web may suppress info-level framework logs. Explicit stdout keeps
        // this diagnostic channel available to Docker / service log collection.
        log: record => console.info(`agent-hint/trace ${JSON.stringify(record)}`),
        ...writeSessionRecord === undefined ? {} : { writeSessionRecord } });
    const bridge = controlEnabled
        ? new LifecycleBridge({
            // Motor validates empty messages before decoding headers. Its legacy
            // body verb identifies management at ingress and through dispatch.
            protocol: wireFormat === 'header' ? protocol : undefined,
            client: new SessionControlClient({
                endpoint: sessionControl?.endpoint ?? chatCompletionsURL(options().baseURL),
                resolveApiKey: async () => resolveApiKey(options()),
                resolveConnection: async () => {
                    const connection = options();
                    const endpoint = sessionControl?.endpoint ?? chatCompletionsURL(connection.baseURL);
                    if (connection.apiKeyEnv !== undefined && new URL(endpoint).origin !== new URL(connection.baseURL).origin) {
                        throw new Error('llm-agent-hint: refusing to forward model credentials to a different control origin');
                    }
                    return {
                        endpoint,
                        apiKey: await resolveApiKey(connection),
                        authHeader: connection.authHeader,
                    };
                },
                model: options().models[0]?.id ?? 'default',
                timeoutMs: sessionControl?.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
                retries: sessionControl?.retries ?? DEFAULT_CONTROL_RETRIES,
                trace,
                warn: (message, error) => {
                    ctx.logger.warn(message);
                    if (error !== undefined)
                        ctx.logger.warn(error);
                },
            }),
            pendingOpAwaitMs: sessionControl?.pendingOpAwaitMs ?? DEFAULT_PENDING_OP_AWAIT_MS,
            continueWithoutHint: sessionControl?.continueWithoutHint !== false,
            warn: message => ctx.logger.warn(message),
        })
        : undefined;
    bridge?.subscribe(ctx);
    if (bridge !== undefined && sessionControl?.pluginTriggers !== false) {
        ctx.inject(['typertGateway'], (scope) => { scope.plugin(AgentHintSignals, bridge); });
        ctx.inject(['workspaceRegistry'], (scope) => {
            try {
                scope.effect(() => observeArchives(scope.workspaceRegistry, id => bridge.onSessionArchived(id), id => bridge.onSessionUnarchived(id)), 'agent-hint: observe public archive methods');
            }
            catch (error) {
                ctx.logger.warn('agent-hint: archive observer unavailable; disposal stop remains active', error);
            }
        });
    }
    // `null` survives schema resolution (the optional-object default only
    // covers the absent case); treat it as absent too so no empty
    // `cache_control` block ever reaches a hint.
    const cacheControl = config.agentHint?.cacheControl ?? undefined;
    ctx.llm.registerConfigurableProviders([
        { provider, displayName: 'DeepSeek (agent-hint)', settingsNs: ctx.fiber.entry?.options.id ?? name, settingsPath: [], declared: true },
    ]);
    const chained = (request) => ctx.get('deepseekLlmApiExtensions')?.prepare(request)
        ?? Promise.resolve({ fields: {}, accept: () => Promise.resolve() });
    // rc.1 registerDeepSeekProvider replaces prepareExtensions after spreading
    // its arguments. The public Adapter API preserves this route's callback.
    const authForConnection = async (connection) => {
        const key = await resolveApiKey(connection);
        const headers = {};
        if (key !== undefined)
            headers[connection.authHeader] = connection.authHeader === 'authorization' ? `Bearer ${key}` : key;
        return { headers };
    };
    /** Per-kind degradation tally, surfaced in every report and readable from the log. */
    const degradeCounts = new Map();
    const adapter = config.transport === 'chat' ? new ChatCompletionsAdapter({
        options,
        providerName: 'DeepSeek (agent-hint)',
        resolveAuth: authForConnection,
        bridge,
        signal: lifetime.signal,
        trace,
        protocol,
        prepareHint: request => {
            if (!hintEnabled)
                return undefined;
            const id = request.sessionId === undefined ? undefined : SessionId(request.sessionId);
            // Unknown parentage is omitted; timing alone cannot identify a fork.
            const facts = bridge?.facts(id) ?? { seeded: false, firstOrdinarySent: true, parentSessionId: undefined };
            return buildAgentHint({ sessionId: request.sessionId, purpose: request.purpose,
                parentSessionId: facts.parentSessionId, cacheControl,
                seeded: facts.seeded, firstOrdinarySent: facts.firstOrdinarySent });
        },
        onAccepted: request => {
            if (hintEnabled && request.purpose === undefined)
                bridge?.noteOrdinaryRequest(request.sessionId === undefined ? undefined : SessionId(request.sessionId), request.model);
        },
        // Degradations are silent by design, so they are counted and reported here instead.
        // The running count per kind turns the log into a usable metric: a line that keeps
        // climbing means a backend started answering differently, long before a user
        // notices the missing acceleration.
        onDegrade: degradation => {
            const count = (degradeCounts.get(degradation.kind) ?? 0) + 1;
            degradeCounts.set(degradation.kind, count);
            ctx.logger.warn(`llm-agent-hint: degraded (${degradation.kind}) x${count}: ${degradation.detail}`);
        },
    }) : new AgentHintAdapter({
        options,
        providerName: 'DeepSeek (agent-hint)',
        resolveUserId: getOrCreateAnonymousUserId,
        resolveAttachments: () => ctx.get('attachments'),
        resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
        resolveAuth: async (connection) => {
            const auth = await authForConnection(connection);
            const scope = messagesHeaders.getStore();
            if (scope)
                scope.headers = auth.headers;
            return auth;
        },
        discoverModels: route => Promise.resolve(options().models.map(model => catalogModelInfo(route, model))),
        prepareExtensions: hintEnabled
            ? agentHintPrepareExtensions({
                chained,
                streamLease: true,
                protocol,
                trace,
                ...bridge === undefined ? {} : { bridge },
                ...cacheControl === undefined ? {} : { cacheControl },
            })
            : chained,
    }, bridge, lifetime.signal, protocol !== undefined);
    const registration = ctx.llm.registerAdapter([provider], adapter);
    let signature = '';
    const refresh = () => {
        const current = options();
        const next = JSON.stringify(current);
        if (next === signature)
            return;
        signature = next;
        registration.replace([provider]);
        ctx.logger.info(`agent-hint: provider=${provider} origin=${new URL(current.baseURL).origin} models=${current.models.length} credential=${current.apiKeyEnv === undefined ? 'none' : current.credentialInherited ? 'inherited-reference' : 'explicit-reference'}`);
        if (current.models.length === 0)
            ctx.logger.warn('agent-hint: no selectable models; configure the source llm-deepseek route or explicit plugin models');
    };
    // Source changes are scoped to a sibling fiber; topology changes include reload/remove.
    ctx.on('loader/volatile-update', refresh, { global: true });
    ctx.on('loader/config-update', refresh, { global: true });
    ctx.on('loader/entry-init', refresh, { global: true });
    // 0.2.2 additionally announces a catalog change on the route itself, which is the
    // narrowest signal for an inherited `models`/`baseURL` edit. It is an addition, not a
    // replacement: the loader/`internal/status` path below stays as the fallback so a host
    // that never emits it still refreshes.
    ctx.on('llm/models-updated', provider => {
        if (provider !== INHERIT_SOURCE_ID)
            return;
        try {
            refresh();
        }
        catch (error) {
            ctx.logger.warn('agent-hint: source refresh failed', error);
        }
    }, { global: true });
    // Entry creation precedes activation. Refresh after a source reaches/leaves
    // active state too, including disable, removal and re-addition.
    let disposed = false;
    let refreshQueued = false;
    ctx.effect(() => () => { disposed = true; }, 'agent-hint: catalog refresh');
    ctx.on('internal/status', fiber => {
        if (fiber.entry?.options.id !== 'llm-deepseek' || refreshQueued)
            return;
        refreshQueued = true;
        queueMicrotask(() => {
            refreshQueued = false;
            if (!disposed) {
                try {
                    refresh();
                }
                catch (error) {
                    ctx.logger.warn('agent-hint: source refresh failed', error);
                }
            }
        });
    }, { global: true });
    refresh();
}
