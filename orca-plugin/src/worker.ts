// Stream Deck Bridge worker: Orcaのエージェント状態の変化を、その場でStream Deckプラグインへ送る。
// Orcaはこのファイルを読み込み時に変換する(ビルド不要)。
import type { OrcaWorkerApi } from 'orca/worker'

import { createPoster, HEARTBEAT_INTERVAL_MS, StreamDeckBridge } from './bridge.ts'

const STATUS_ITEM_ID = 'stream-deck-bridge'
let heartbeatTimer: ReturnType<typeof setInterval> | undefined

export default function activate(orca: OrcaWorkerApi): void {
  const bridge = new StreamDeckBridge(createPoster(), (connected) => {
    // 接続状態だけを表示する。状態の中身やタスク名はログにも出さない。
    orca.log(connected ? 'connected to the Stream Deck plugin' : 'the Stream Deck plugin is not reachable')
    void orca.host
      .call('statusBar.update', {
        id: STATUS_ITEM_ID,
        tone: connected ? 'success' : 'warning',
        tooltip: connected
          ? 'Stream Deck Bridge: sending task status to the Stream Deck plugin'
          : 'Stream Deck Bridge: the Stream Deck plugin is not reachable on 127.0.0.1:37654'
      })
      .catch(() => undefined)
  })

  orca.events.on('agent.status.changed', (change) => bridge.handleStatus(change))

  void bridge.heartbeat()
  heartbeatTimer = setInterval(() => void bridge.heartbeat(), HEARTBEAT_INTERVAL_MS)
}

export function deactivate(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = undefined
}
