import { describe, expect, it } from 'vitest'
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { encodeHint, HeaderProtocol, servingPosition } from '../src/header-protocol.ts'

const id = '测试-a'
const session = Session.create(SessionId(id))
const identity = { session_id: id }
const input = { model: 'm', messages: [{ content: '界'.repeat(128) }] }

function scenario() {
  const protocol = new HeaderProtocol(() => session)
  protocol.created(session)
  let seq = 0
  const event = (type: string, time: number, data = {}) =>
    protocol.event(session, { type, time, seq: seq++, data } as SessionEvent)
  return { protocol, event }
}

describe('Motor header scheduling contract', () => {
  it.each([['pause', 'offload'], ['resume', 'prefetch'], ['compact', 'evict'], ['stop', 'evict']] as const)(
    '%s targets the session at the appropriate epoch', (state, edit) => {
      const { protocol, event } = scenario()
      event('compaction/end', 1, { error: 'summary failed' })
      event('compaction/end', 2)
      const hint = protocol.manage(id, state)!
      expect(JSON.parse(Buffer.from(encodeHint(hint), 'base64url').toString())).toEqual({
        session: { session_id: id, state, call_index: 1, epoch: state === 'compact' ? 0 : 1 },
        context_management: { manage_request: true, edits: [{ type: edit, target: 'session' }] },
      })
    })
  it('changes priority within the turn and only commits cache signatures after acceptance', () => {
    const { protocol, event } = scenario()
    event('turn/start', 1); event('step/start', 2)
    const first = protocol.ordinary(identity, input)!
    expect(first.hint).toMatchObject({ priority_control: { priority: { level: 3, reason: 'user_waiting' } },
      cache_control: { ttl_s: 600, msg_offset: 1 } })
    first.accept()
    event('step/end', 10); event('step/start', 12)
    const next = protocol.ordinary(identity, input)!
    expect(next.hint).toMatchObject({ session: { call_index: 2 },
      priority_control: { priority: { level: 1, reason: 'critical_path' } }, cache_control: { ttl_s: 60 } })
    const changed = { ...input, tools: [{ name: 'search' }] }
    expect(protocol.ordinary(identity, changed)!.hint.cache_control).toBeUndefined()
    expect(protocol.ordinary(identity, changed)!.hint.cache_control).toBeUndefined()
    protocol.ordinary(identity, changed)!.accept()
    expect(protocol.ordinary(identity, changed)!.hint.cache_control).toBeDefined()
    expect(protocol.ordinary(identity, { ...changed, model: 'other' })!.hint.cache_control).toBeUndefined()
    event('compaction/end', 13)
    expect(protocol.ordinary(identity, changed)!.hint.cache_control).toBeUndefined()
    event('step/end', 20); event('turn/start', 30); event('step/start', 4_000_020)
    expect(protocol.ordinary(identity, changed)!.hint.cache_control?.ttl_s).toBe(3600)
  })
  it('skips short prefixes and explicit opt-outs', () => {
    const { protocol } = scenario()
    expect(protocol.ordinary(identity, { ...input, messages: [{ content: 'hi' }] })!.hint.cache_control).toBeUndefined()
    const off = new HeaderProtocol(() => session, false, false)
    off.created(session)
    expect(off.ordinary(identity, input)!.hint).toEqual({ session: { session_id: id, state: 'append', call_index: 1, epoch: 0 } })
  })
  it('omits unrepresentable identities and unavailable facts without emitting cache edits', () => {
    const { protocol } = scenario()
    const long = 'a'.repeat(4096)
    expect(protocol.ordinary({ session_id: long }, input)).toBeUndefined()
    expect(protocol.manage(long, 'stop')).toBeUndefined()
    const missing = new HeaderProtocol(() => { throw Error('unavailable') })
    expect(missing.ordinary(identity, input)).toBeUndefined()
    expect(missing.manage(id, 'stop')).toBeUndefined()
  })
  it('excludes inherited events and failed compactions from replay', () => {
    const initial = servingPosition.init(session.header, 2 as typeof session.inheritedEventCount)
    const step = { type: 'step/start', seq: 1, data: {}, time: 5 } as SessionEvent
    expect(servingPosition.apply(initial, step)).toBe(initial)
    expect(servingPosition.apply(initial, { ...step, seq: 2 } as SessionEvent).calls).toBe(1)
  })
})
