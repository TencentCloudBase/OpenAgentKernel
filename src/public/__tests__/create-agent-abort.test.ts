import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SandboxInstance, SandboxRuntime } from '../../sandbox/types.js'

const { query } = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>(),
  query,
}))

const { createAgent } = await import('../create-agent.js')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function createSandbox() {
  return { id: 'sandbox-test', request: vi.fn(), release: vi.fn(async () => {}) }
}

async function startSession(acquire: SandboxRuntime['acquire']) {
  const sandbox = { runtime: { backend: 'test', acquire }, cloudbaseTools: false }
  return createAgent({
    envId: 'env-test',
    model: { id: 'glm-5.1', apiKey: 'test-key' },
    session: { enabled: false },
    sandbox,
  }).startSession({ userId: 'user-test' })
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of stream) {
    // Drive the query to completion.
  }
}

describe('Session.abort sandbox cleanup', () => {
  beforeEach(() => {
    query.mockReset()
    query.mockImplementation(async function* () {})
  })

  it('releases a sandbox acquired after abort and skips the SDK query', async () => {
    const started = deferred<void>()
    const pending = deferred<SandboxInstance>()
    const sandbox = createSandbox()
    const session = await startSession(() => {
      started.resolve()
      return pending.promise
    })

    const stream = session.send('hello')[Symbol.asyncIterator]()
    const running = stream.next()
    await started.promise
    const aborting = session.abort()
    pending.resolve(sandbox)
    await aborting

    expect(sandbox.release).toHaveBeenCalledTimes(1)
    expect(await running).toMatchObject({
      done: false,
      value: { sessionUpdate: 'agent_phase', phase: 'idle' },
    })
    expect(await stream.next()).toMatchObject({ done: true })
    expect(query).not.toHaveBeenCalled()

    await session.abort()
    expect(sandbox.release).toHaveBeenCalledTimes(1)
  })

  it('can acquire a fresh sandbox after the aborted acquisition rejects', async () => {
    const started = deferred<void>()
    const pending = deferred<SandboxInstance>()
    const sandbox = createSandbox()
    const acquire = vi.fn<SandboxRuntime['acquire']>()
      .mockImplementationOnce(() => {
        started.resolve()
        return pending.promise
      })
      .mockResolvedValueOnce(sandbox)
    const session = await startSession(acquire)

    const running = drain(session.send('hello'))
    await started.promise
    const aborting = session.abort()
    pending.reject(new Error('sandbox unavailable'))
    await Promise.all([aborting, running])
    expect(query).not.toHaveBeenCalled()

    await drain(session.send('try again'))
    expect(acquire).toHaveBeenCalledTimes(2)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0][0].options.sessionId).toBe(session.id)
    expect(query.mock.calls[0][0].options.resume).toBeUndefined()
    await session.abort()
    expect(sandbox.release).toHaveBeenCalledTimes(1)
  })

  it('waits for the same release when abort is called twice', async () => {
    const released = deferred<void>()
    const sandbox = createSandbox()
    sandbox.release.mockReturnValue(released.promise)
    const session = await startSession(async () => sandbox)
    await drain(session.send('hello'))

    const first = session.abort()
    let secondFinished = false
    const second = session.abort().then(() => { secondFinished = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const finishedBeforeRelease = secondFinished
    released.resolve()
    await Promise.all([first, second])

    expect(finishedBeforeRelease).toBe(false)
    expect(sandbox.release).toHaveBeenCalledTimes(1)
  })
})
