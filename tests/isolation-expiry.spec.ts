import { describe, it, expect, vi, afterEach } from 'vitest'
import { ISOLATION_TTL_MS, LifecycleBridge } from '../lib/types/lifecycle-bridge.js'

/**
 * Isolation is a pause on the optional Hint path, not a life sentence. These tests pin
 * the expiry so a transient control failure cannot cost a long session its acceleration
 * for the rest of its life — the failure mode that made "keep using the session" feel
 * like a stuck conversation.
 */
const bridgeWith = () => new LifecycleBridge({
  client: { send: async () => ({ status: 'unknown' }) } as never,
  pendingOpAwaitMs: 10,
  continueWithoutHint: true,
})

/** Drive one unconfirmed compaction, which is what isolates a session. */
const isolate = async (bridge: LifecycleBridge, id: string) => {
  bridge.noteOrdinaryRequest(id as never, 'm')
  bridge.onSessionEvent({ id } as never, { type: 'compaction/end', data: {} } as never)
  // The quarantine lands in a promise continuation, so flush microtasks only: fake
  // timers would freeze a setTimeout here.
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

afterEach(() => vi.useRealTimers())

describe('isolation expiry', () => {
  it('stops omitting the hint once the isolation TTL has elapsed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-11T00:00:00Z'))
    const bridge = bridgeWith()
    try {
      await isolate(bridge, 'session-a')
      // Guard the fixture: an unconfirmed compaction really does isolate the session.
      expect(bridge.shouldOmitHint('session-a' as never)).toBe(true)

      vi.setSystemTime(Date.now() + ISOLATION_TTL_MS - 1_000)
      expect(bridge.shouldOmitHint('session-a' as never)).toBe(true)

      vi.setSystemTime(Date.now() + 2_000)
      expect(bridge.shouldOmitHint('session-a' as never)).toBe(false)
    } finally { bridge.dispose() }
  })

  it('keeps an unrelated session unaffected while another is isolated', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-11T00:00:00Z'))
    const bridge = bridgeWith()
    try {
      await isolate(bridge, 'session-a')
      expect(bridge.shouldOmitHint('session-b' as never)).toBe(false)
    } finally { bridge.dispose() }
  })
})
