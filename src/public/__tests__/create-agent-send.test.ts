import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgent } from '../create-agent.js'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>(),
  query,
}))

describe('Session.send', () => {
  beforeEach(() => {
    query.mockReset()
  })

  function startSession() {
    return createAgent({
      envId: 'env-test',
      model: { id: 'test-model', apiKey: 'test-key', apiBaseUrl: 'http://127.0.0.1' },
      sandbox: { enabled: false },
    }).startSession({ userId: 'user-test' })
  }

  it('starts a new SDK session when an earlier send was never consumed', async () => {
    query.mockImplementation(async function* () {})
    const session = await startSession()

    session.send('Discarded prompt')
    expect(query).not.toHaveBeenCalled()

    const first = session.send('First consumed prompt')[Symbol.asyncIterator]()
    expect(await first.next()).toMatchObject({ done: true })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0][0].options.sessionId).toBe(session.id)
    expect(query.mock.calls[0][0].options.resume).toBeUndefined()

    const next = session.send('Follow-up')[Symbol.asyncIterator]()
    expect(await next.next()).toMatchObject({ done: true })
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1][0].options.resume).toBe(session.id)
    expect(query.mock.calls[1][0].options.sessionId).toBeUndefined()
  })

  it('aborts the running query when a later send has not been consumed', async () => {
    query.mockImplementation(async function* () {
      yield { type: 'result', subtype: 'success' }
    })
    const session = await startSession()
    const active = session.send('Active prompt')[Symbol.asyncIterator]()

    try {
      expect(await active.next()).toMatchObject({ done: false })
      const { signal } = query.mock.calls[0][0].options.abortController
      expect(signal.aborted).toBe(false)

      session.send('Pending prompt')
      expect(query).toHaveBeenCalledTimes(1)
      await session.abort()

      expect(signal.aborted).toBe(true)
    } finally {
      await active.return?.()
    }
  })
})
