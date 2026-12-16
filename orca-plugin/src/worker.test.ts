// Orcaが動かすのと同じ形でワーカーを起動し、送る内容を確かめる。
import { assert, mountWorker, test } from 'orca/testing'
import * as main from './worker'

type Sent = { url: string; body: Record<string, unknown> }

function stubFetch(ok: boolean): Sent[] {
  const sent: Sent[] = []
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) })
    if (!ok) throw new Error('connection refused')
    return { ok: true } as Response
  }) as typeof fetch
  return sent
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

test('sends only the pane, state and time of each status change to localhost', async () => {
  const sent = stubFetch(true)
  const worker = await mountWorker(main)
  await worker.emit('agent.status.changed', {
    workspaceId: 'folder:abc',
    paneKey: 'structured-agent-session-s1:leaf',
    title: 'secret task title',
    state: 'waiting',
    receivedAt: 1_000,
    sessionId: 'provider-session'
  })
  await settle()
  assert.deepEqual(sent.map((item) => item.url), [
    'http://127.0.0.1:37654/orca/push',
    'http://127.0.0.1:37654/orca/push'
  ])
  assert.deepEqual(sent[0]?.body, { v: 1, type: 'hello' })
  assert.deepEqual(sent[1]?.body, {
    v: 1,
    type: 'status',
    paneKey: 'structured-agent-session-s1:leaf',
    state: 'waiting',
    receivedAt: 1_000
  })
  assert.deepEqual(worker.host.callsOf('statusBar.update'), [
    {
      id: 'stream-deck-bridge',
      tone: 'success',
      tooltip: 'Stream Deck Bridge: sending task status to the Stream Deck plugin'
    }
  ])
  await worker.deactivate()
})

test('shows a warning when the Stream Deck plugin is not running', async () => {
  stubFetch(false)
  const worker = await mountWorker(main)
  await settle()
  const updates = worker.host.callsOf('statusBar.update') as { tone: string }[]
  assert.equal(updates.at(-1)?.tone, 'warning')
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})
