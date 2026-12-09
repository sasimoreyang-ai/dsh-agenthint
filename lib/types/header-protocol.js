import { z } from 'zod';
export function encodeHint(hint) {
    return Buffer.from(JSON.stringify(hint), 'utf8').toString('base64url');
}
const counters = z.object({
    inherited: z.number().int().nonnegative(), calls: z.number().int().nonnegative(),
    turnCalls: z.number().int().nonnegative(), epoch: z.number().int().nonnegative(),
    end: z.number().nullable(), gap: z.number().nullable(), rewritten: z.boolean(),
});
const empty = (inherited = 0) => ({ inherited, calls: 0, turnCalls: 0, epoch: 0,
    end: null, gap: null, rewritten: false });
// The stock projection registry replays restored sessions and then advances
// once per event. Unrelated plugin records do not allocate or change state.
export const servingPosition = {
    key: 'agenthint/header-position', stateSchema: counters, stateVersion: 1,
    init: (_header, inherited) => empty(inherited),
    apply(state, event) {
        if (event.seq < state.inherited)
            return state;
        switch (event.type) {
            case 'turn/start': return { ...state, turnCalls: 0 };
            case 'step/start': return { ...state, calls: state.calls + 1, turnCalls: state.turnCalls + 1,
                gap: state.end === null ? null : event.time - state.end };
            case 'step/end': return { ...state, end: event.time, rewritten: false };
            case 'compaction/end': return event.data.error === undefined ? { ...state, epoch: state.epoch + 1, rewritten: true } : state;
            default: return state;
        }
    },
};
// A short prefix cannot fill a KV block. Stop scanning once a block's worth
// of text is present. Media bytes and provider file IDs are not text tokens.
function fillsBlock(value, units = { count: 0 }) {
    if (typeof value === 'string') {
        for (const char of value) {
            units.count += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(char) ? 4 : 1;
            if (units.count >= 512)
                return true;
        }
    }
    else if (Array.isArray(value)) {
        return value.some(item => fillsBlock(item, units));
    }
    else if (value && typeof value === 'object') {
        const block = value;
        return ['text', 'content', 'thinking', 'reasoning_content', 'tool_calls', 'function', 'arguments']
            .some(key => fillsBlock(block[key], units));
    }
    return false;
}
// Keep the encoded field within common HTTP header limits, even for custom IDs.
function fitsIdentity(id, parent) {
    return Buffer.byteLength(JSON.stringify([id, parent]), 'utf8') <= 2048;
}
export class HeaderProtocol {
    sessionOf;
    priority;
    cache;
    format;
    signatures = new WeakMap();
    constructor(sessionOf, priority = true, cache = true, format = 'header') {
        this.sessionOf = sessionOf;
        this.priority = priority;
        this.cache = cache;
        this.format = format;
    }
    readPosition;
    observed = new WeakMap();
    // Minimal profiles may lack the registry. Track fresh sessions from creation;
    // a restored session needs a replayed position before we can name its epoch.
    created(session) {
        if (session.firstLiveSeq <= session.inheritedEventCount)
            this.observed.set(session, empty(session.inheritedEventCount));
    }
    event(session, event) {
        const prior = this.observed.get(session);
        if (prior)
            this.observed.set(session, servingPosition.apply(prior, event));
    }
    position(session) {
        if (!session)
            return empty();
        try {
            return this.readPosition?.(session) ?? this.observed.get(session);
        }
        catch {
            return this.observed.get(session);
        }
    }
    resolvePosition(id, source) {
        try {
            const session = source ?? this.sessionOf(id);
            const facts = this.position(session);
            return facts && { session, facts };
        }
        catch {
            // Looking up scheduling metadata is advisory on both transports.
            return undefined;
        }
    }
    ordinary(identity, body) {
        const resolved = this.resolvePosition(identity.session_id);
        if (!resolved)
            return undefined;
        const { session: live, facts } = resolved;
        if (!fitsIdentity(identity.session_id, identity.parent_session_id))
            return undefined;
        const fresh = facts.calls <= 1 && (!live || live.firstLiveSeq === 0);
        const state = fresh && identity.session_control?.type === 'start' ? 'start' : 'append';
        const hint = { session: { session_id: identity.session_id,
                call_index: Math.max(1, facts.calls), epoch: facts.epoch, state } };
        if (identity.parent_session_id !== undefined)
            hint.session.parent_session_id = identity.parent_session_id;
        if (this.priority) {
            const priority = facts.turnCalls <= 1
                ? { level: 3, reason: 'user_waiting' }
                : { level: 1, reason: 'critical_path' };
            if (this.format === 'motor')
                hint.priority = priority;
            else
                hint.priority_control = { priority };
        }
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const tools = Array.isArray(body.tools) ? body.tools.map(t => t?.function?.name ?? t?.name).sort() : [];
        const signature = JSON.stringify([body.model, tools]);
        const previous = live && this.signatures.get(live);
        const stable = previous === undefined ? facts.calls <= 1 : signature === previous;
        if (this.cache && live && stable && !facts.rewritten && messages.length && fillsBlock([body.system, messages])) {
            const seconds = facts.gap !== null && facts.gap > 0 ? Math.round(facts.gap / 500) : 600;
            hint.cache_control = { type: 'ephemeral', ttl_s: Math.max(60, Math.min(3600, seconds)), msg_offset: messages.length };
        }
        return { hint, accept: () => { if (live)
                this.signatures.set(live, signature); } };
    }
    manage(id, state, parent, session) {
        const position = this.resolvePosition(id, session)?.facts;
        if (!position || !fitsIdentity(id, parent))
            return undefined;
        const { epoch } = position;
        const call_index = Math.max(1, position.calls);
        const targetEpoch = state === 'compact' ? Math.max(0, epoch - 1) : epoch;
        const edits = { pause: 'offload', resume: 'prefetch', stop: 'evict', compact: 'evict' };
        return { session: { session_id: id, call_index, epoch: targetEpoch, state,
                ...(parent === undefined ? {} : { parent_session_id: parent }) },
            context_management: { manage_request: true, edits: [{ type: edits[state], target: 'session' }] } };
    }
}
