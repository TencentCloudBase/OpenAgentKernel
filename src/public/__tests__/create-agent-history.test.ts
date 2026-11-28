import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { CloudBaseSessionStore } from '../../session-store/index.js'
import { createAgent } from '../create-agent.js'

const projectKey = 'history-test'
const sessionId = '00000000-0000-4000-8000-000000000001'
const key = { projectKey, sessionId }

async function resumeWithEntries(entries: SessionStoreEntry[]) {
  const store = new CloudBaseSessionStore({ projectKey })
  await store.append(key, entries)

  const agent = createAgent({
    envId: projectKey,
    model: 'glm-5.1',
    session: { store, projectKey },
    sandbox: { enabled: false },
  })
  return agent.resumeSession(sessionId)
}

describe('Session.getHistory', () => {
  it('replays every fragment of a message and pairs its tool results in order', async () => {
    const messageId = 'msg_shared'
    const session = await resumeWithEntries([
      {
        type: 'assistant',
        uuid: 'entry-text',
        timestamp: 1000,
        message: { id: messageId, content: [{ type: 'text', text: 'Checking both items.' }] },
      },
      {
        type: 'assistant',
        uuid: 'entry-call-1',
        timestamp: 1001,
        message: { id: messageId, content: [{ type: 'tool_use', id: 'tool_1', name: 'lookup', input: { n: 1 } }] },
      },
      {
        type: 'assistant',
        uuid: 'entry-call-2',
        timestamp: 1002,
        message: { id: messageId, content: [{ type: 'tool_use', id: 'tool_2', name: 'lookup', input: { n: 2 } }] },
      },
      {
        type: 'user',
        uuid: 'entry-result-2',
        timestamp: 1003,
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool_2', content: 'Unavailable', is_error: true }] },
      },
      {
        type: 'user',
        uuid: 'entry-result-1',
        timestamp: 1004,
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'Found' }] },
      },
    ])

    expect(await session.getHistory({ limit: 20 })).toEqual([
      {
        id: messageId,
        conversationId: sessionId,
        role: 'assistant',
        status: 'done',
        createdAt: 1000,
        parts: [
          { type: 'text', text: 'Checking both items.' },
          { type: 'tool_call', toolUseId: 'tool_1', toolName: 'lookup', input: { n: 1 } },
          { type: 'tool_result', toolUseId: 'tool_1', output: 'Found', isError: false },
          { type: 'tool_call', toolUseId: 'tool_2', toolName: 'lookup', input: { n: 2 } },
          { type: 'tool_result', toolUseId: 'tool_2', output: 'Unavailable', isError: true },
        ],
      },
    ])
  })

  it('replays a single entry without a message ID using its UUID', async () => {
    const session = await resumeWithEntries([
      { type: 'user', uuid: 'entry-user', timestamp: 1000, message: { content: 'Hello.' } },
    ])

    expect(await session.getHistory()).toEqual([
      {
        id: 'entry-user',
        conversationId: sessionId,
        role: 'user',
        status: 'done',
        createdAt: 1000,
        parts: [{ type: 'text', text: 'Hello.' }],
      },
    ])
  })
})
