import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ChatCompletionsAdapter } from '../src/chat-adapter.ts'
import { resolveAdapterOptions } from '../src/config.ts'

/**
 * Every AgentHint capability is optional: hint construction, lifecycle control and the
 * trace channel may fail without the conversation noticing. These tests drive the real
 * adapter and assert that the request still leaves the process, carrying whatever the
 * transport can express, and that each fallback is reported rather than silent.
 */
const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const normal = event({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'
const options = { provider: 'p', model: 'm', messages: [{ role: 'user', content: 'hi' }] } as GenerateOptions
const connection = () => resolveAdapterOptions({
  baseURL: 'http://fixture.test',
  models: [{ id: 'm', name: 'Configured model', contextWindow: 4096, maxTokens: 128 }],
  thinking: 'disabled',
})
const adapter = (extra: Record<string, unknown> = {}) => new ChatCompletionsAdapter({
  options: connection, resolveAuth: async () => ({ headers: {} }), ...extra,
})
async function collect(a: ChatCompletionsAdapter, request = options) {
  const chunks: StreamChunk[] = []
  for await (const c of a.stream(request)) chunks.push(c)
  return chunks
}
const bodyOf = (fetch: { mock: { calls: unknown[][] } }) =>
  JSON.parse((fetch.mock.calls[0]![1] as { body: string }).body)
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('optional capabilities degrade instead of failing the turn', () => {
  it('sends a bare chat request when hint construction throws', async () => {
    const fetch = vi.fn(async () => new Response(normal))
    vi.stubGlobal('fetch', fetch)
    const degraded: string[] = []
    const chunks = await collect(adapter({
      prepareHint: () => { throw new Error('hint builder exploded') },
      onDegrade: (d: { kind: string }) => degraded.push(d.kind),
    }))
    // The turn completed, the request really went out, and it carried no hint.
    expect(chunks.at(-1)).toMatchObject({ type: 'finish' })
    expect(fetch).toHaveBeenCalled()
    expect(bodyOf(fetch as never)).not.toHaveProperty('agent_hint')
    expect(degraded).toContain('hint-unavailable')
  })

  it('drops a message whose role the transport cannot express', async () => {
    const fetch = vi.fn(async () => new Response(normal))
    vi.stubGlobal('fetch', fetch)
    await collect(adapter(), { ...options, messages: [
      { role: 'user', content: 'keep me' },
      { role: 'bogus' as never, content: 'drop me' },
    ] } as never)
    const body = bodyOf(fetch as never)
    expect(body.messages).toHaveLength(1)
    expect(body.messages[0]).toMatchObject({ role: 'user', content: 'keep me' })
  })

  it('falls back to the model default when the requested effort is not offered', async () => {
    const fetch = vi.fn(async () => new Response(normal))
    vi.stubGlobal('fetch', fetch)
    await collect(adapter(), { ...options, reasoningEffort: 'ultra' } as never)
    // `thinking: 'disabled'` gives the model a single level, so the request must not
    // carry an effort the backend never advertised.
    expect(bodyOf(fetch as never).reasoning_effort).toBe('none')
  })

  it('reports a kept-but-truncated answer through onDegrade', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(event({ choices: [{ delta: { content: 'partial' } }] }))))
    const degraded: string[] = []
    const chunks = await collect(adapter({ onDegrade: (d: { kind: string }) => degraded.push(d.kind) }))
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'partial' })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish' })
    expect(degraded.length).toBeGreaterThan(0)
  })
})
