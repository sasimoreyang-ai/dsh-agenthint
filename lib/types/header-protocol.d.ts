import { z } from 'zod';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { AgentHintWire, SessionControlVerb } from './types.ts';
import type { HeaderHint } from './trace-record.ts';
export type { HeaderHint } from './trace-record.ts';
type ManageState = Exclude<SessionControlVerb, 'start'>;
export declare function encodeHint(hint: HeaderHint): string;
declare const counters: z.ZodObject<{
    inherited: z.ZodNumber;
    calls: z.ZodNumber;
    turnCalls: z.ZodNumber;
    epoch: z.ZodNumber;
    end: z.ZodNullable<z.ZodNumber>;
    gap: z.ZodNullable<z.ZodNumber>;
    rewritten: z.ZodBoolean;
}, z.core.$strip>;
type Counters = z.infer<typeof counters>;
export declare const servingPosition: ProjectionDefinition<'agenthint/header-position', Counters>;
export interface WireBody {
    model?: unknown;
    messages?: unknown;
    tools?: unknown;
    system?: unknown;
}
export declare class HeaderProtocol {
    private readonly sessionOf;
    private readonly priority;
    private readonly cache;
    private readonly format;
    private readonly signatures;
    constructor(sessionOf: (id: string) => Session | undefined, priority?: boolean, cache?: boolean, format?: 'motor' | 'header');
    readPosition?: (session: Session) => Counters;
    private readonly observed;
    created(session: Session): void;
    event(session: Session, event: SessionEvent): void;
    private position;
    private resolvePosition;
    ordinary(identity: AgentHintWire, body: WireBody): {
        hint: HeaderHint;
        accept: () => void;
    } | undefined;
    manage(id: string, state: ManageState, parent?: string, session?: Session): HeaderHint | undefined;
}
