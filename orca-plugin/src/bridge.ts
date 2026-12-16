// Stream Deck Bridge: Orcaの `agent.status.changed` をStream Deckプラグインへ送る部分。
// Orcaの型に依存しない純粋なコードにして、Orcaの外(Node test runner)でも検証できるようにする。

/** Stream Deckプラグインのフック受信サーバー。localhost固定。 */
export const BRIDGE_ENDPOINT = "http://127.0.0.1:37654/orca/push";
export const BRIDGE_PROTOCOL_VERSION = 1;
/** Stream Deck側が「ブリッジが生きている」と判断できるよう、変化が無くても送る間隔。 */
export const HEARTBEAT_INTERVAL_MS = 30_000;
const POST_TIMEOUT_MS = 1_500;
const PANE_KEY_PATTERN = /^[^\u0000-\u001f\u007f]{1,400}$/;
const STATES = new Set(["working", "waiting", "blocked", "done"]);

export type BridgeState = "working" | "waiting" | "blocked" | "done";

/**
 * Stream Deckへ送るメッセージ。
 * 会話本文、プロンプト、ツール入出力、タイトル、パスは含めない。
 */
export type BridgeMessage =
  | { v: 1; type: "hello" }
  | { v: 1; type: "status"; paneKey: string; state: BridgeState; receivedAt: number };

/** `agent.status.changed` のうち、このブリッジが読む項目だけ。 */
export interface AgentStatusChange {
  paneKey: string;
  state: string;
  receivedAt: number;
}

export type BridgePoster = (message: BridgeMessage) => Promise<boolean>;

/** Orcaのイベントを、送ってよい項目だけのメッセージにする。不正な値は送らない。 */
export function statusMessage(change: AgentStatusChange): BridgeMessage | undefined {
  if (typeof change.paneKey !== "string" || !PANE_KEY_PATTERN.test(change.paneKey)) return undefined;
  if (!STATES.has(change.state)) return undefined;
  if (typeof change.receivedAt !== "number" || !Number.isFinite(change.receivedAt)) return undefined;
  return {
    v: BRIDGE_PROTOCOL_VERSION,
    type: "status",
    paneKey: change.paneKey,
    state: change.state as BridgeState,
    receivedAt: change.receivedAt
  };
}

/** 127.0.0.1へJSONを送る。Stream Deckが動いていなければ false を返すだけで、例外にしない。 */
export function createPoster(
  fetchImpl: typeof fetch = fetch,
  endpoint = BRIDGE_ENDPOINT,
  timeoutMs = POST_TIMEOUT_MS
): BridgePoster {
  return async (message) => {
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(timeoutMs)
      });
      return response.ok;
    } catch {
      return false;
    }
  };
}

/**
 * イベントを到着順に1件ずつ送り、Stream Deckとつながっているかを追う。
 * 送れなかったものは再送しない。Stream Deck側はOrca CLIの低頻度の照合で取りこぼしを補う。
 */
export class StreamDeckBridge {
  #queue: Promise<void> = Promise.resolve();
  #connected: boolean | undefined;

  constructor(
    private readonly post: BridgePoster,
    private readonly onConnectionChange: (connected: boolean) => void = () => undefined
  ) {}

  get connected(): boolean {
    return this.#connected === true;
  }

  /** `agent.status.changed` を受けたとき。送信が終わるまで待てる Promise を返す。 */
  handleStatus(change: AgentStatusChange): Promise<void> {
    const message = statusMessage(change);
    return message ? this.#enqueue(message) : this.#queue;
  }

  /** 起動時と一定間隔で呼ぶ。Stream Deck側はこれで「プッシュが使える」と判断する。 */
  heartbeat(): Promise<void> {
    return this.#enqueue({ v: BRIDGE_PROTOCOL_VERSION, type: "hello" });
  }

  #enqueue(message: BridgeMessage): Promise<void> {
    this.#queue = this.#queue.then(async () => {
      const delivered = await this.post(message);
      if (delivered === this.#connected) return;
      this.#connected = delivered;
      this.onConnectionChange(delivered);
    });
    return this.#queue;
  }
}
