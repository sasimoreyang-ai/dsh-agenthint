/** Session control queue, bounded barriers and ordinary-request leases. */
import type { Context } from '@deepseek-ai/cordis';
import type { AgentStatus } from '@deepseek-ai/dsh-agent';
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import type { HeaderProtocol } from './header-protocol.ts';
import type { SessionControlClient } from './control-client.ts';
import { LlmError } from '@deepseek-ai/dsh-llm';
export interface BridgeWarnSink {
    (message: string, error?: unknown): void;
}
export interface LifecycleBridgeOptions {
    protocol?: HeaderProtocol | undefined;
    client: SessionControlClient;
    pendingOpAwaitMs: number;
    /** Let the registered transport use full history without the quarantined cache identity. */
    continueWithoutHint?: boolean;
    /** How long a disposed-but-unsafe session stays quarantined before its state is dropped. */
    quarantineTtlMs?: number;
    warn?: BridgeWarnSink;
}
export declare const DEFAULT_PENDING_OP_AWAIT_MS = 65000;
export declare const MAX_ISOLATED_CACHE_IDS = 4096;
/** How long an isolated id stays out of the Hint path before it is retried in place. */
export declare const ISOLATION_TTL_MS: number;
export declare const DEFAULT_QUARANTINE_TTL_MS: number;
/** @deprecated Retained for API compatibility. Session lineage is no longer inferred by time. */
export declare const COMPACTION_LINEAGE_WINDOW_MS = 60000;
export declare class ControlBarrierError extends LlmError {
    constructor();
}
export declare class LifecycleBridge {
    private readonly options;
    private readonly states;
    private readonly isolatedCacheIds;
    private hintSuspended;
    /** When each isolated id entered the set, so the TTL can expire it. */
    private readonly isolatedSince;
    private lastOrdinarySessionId;
    private disposed;
    private readonly lifetime;
    get signal(): AbortSignal;
    constructor(options: LifecycleBridgeOptions);
    subscribe(ctx: Context): void;
    dispose(): void;
    facts(sessionId: SessionId | undefined): {
        seeded: boolean;
        firstOrdinarySent: boolean;
        parentSessionId: SessionId | undefined;
    };
    shouldOmitHint(sessionId: SessionId | undefined): boolean;
    private isIsolated;
    /** Prefetch is advisory. Pending/unknown mutations must not race new inference. */
    awaitPendingOp(sessionId: SessionId | undefined, signal?: AbortSignal): Promise<void>;
    /** The final state check and reservation run in the same turn of the event loop. */
    private waitForControls;
    /** Hold mutations until the actual model stream finishes, errors or is cancelled. */
    beginOrdinary(sessionId: SessionId | undefined, model: string, signal?: AbortSignal): Promise<() => void>;
    private reserveStream;
    noteOrdinaryRequest(sessionId: SessionId | undefined, model: string): void;
    onSessionCreated(session: Session): void;
    ensureResume(sessionId: SessionId | undefined, model: string): void;
    onAgentStatus(sessionId: SessionId, status: AgentStatus): void;
    onSessionComposing(sessionId: SessionId): void;
    onSessionEvent(session: Session, event: SessionEvent): void;
    onSessionDisposed(session: Session): void;
    /**
     * Drop quarantined states whose TTL has elapsed. Runs on every disposal so the
     * map cannot grow without bound in a long-lived host.
     */
    private sweepQuarantine;
    onSessionArchived(sessionId: SessionId): void;
    onSessionUnarchived(sessionId: SessionId): void;
    private markForPause;
    private maybePauseIfIdle;
    private state;
    private track;
    private quarantine;
}
