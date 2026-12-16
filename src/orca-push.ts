import type { OrcaAgent, OrcaAgentState } from "./orca";

/**
 * Orca用のブリッジプラグイン(`orca-plugin/`)から届くプッシュ通知を扱う。
 *
 * 一覧そのもの(タスク名、種別、ワークスペース)はOrca CLIの `agent list` を土台にし、
 * プッシュされた状態変化をその上に重ねて、CLIを待たずにキーへ反映する。
 * ブリッジから一定時間届かなければ、従来どおりCLIの5秒ポーリングに戻す。
 */

const PANE_KEY_PATTERN = /^[^\u0000-\u001f\u007f]{1,400}$/;
const STATES: ReadonlySet<string> = new Set(["working", "waiting", "blocked", "done"]);
/** ブリッジは30秒ごとにhelloを送る。2回分届かなければ途絶えたとみなす。 */
export const ORCA_PUSH_STALE_MS = 75_000;
/** プッシュが使える間も、取りこぼしと新しいタスクを拾うためにCLIで照合する間隔。 */
export const ORCA_PUSH_RECONCILE_MS = 60_000;

/** CLIの読み取り開始から結果が届くまでの幅。この範囲のプッシュはCLIに含まれていない可能性がある。 */
const BASELINE_MARGIN_MS = 5_000;

export type OrcaPushMessage =
  | { type: "hello" }
  | { type: "status"; paneKey: string; state: OrcaAgentState; receivedAt: number };

/** 受信したJSONを検証する。知らない項目は捨て、会話本文などが混ざっても保持しない。 */
export function parseOrcaPushMessage(value: unknown): OrcaPushMessage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const message = value as Record<string, unknown>;
  if (message.v !== 1) return undefined;
  if (message.type === "hello") return { type: "hello" };
  if (message.type !== "status") return undefined;
  const { paneKey, state, receivedAt } = message;
  if (typeof paneKey !== "string" || !PANE_KEY_PATTERN.test(paneKey)) return undefined;
  if (typeof state !== "string" || !STATES.has(state)) return undefined;
  if (typeof receivedAt !== "number" || !Number.isFinite(receivedAt) || receivedAt <= 0) return undefined;
  return { type: "status", paneKey, state: state as OrcaAgentState, receivedAt };
}

export type OrcaPushResult =
  /** 表示中の一覧が変わった。 */
  | "changed"
  /** 既知のタスクで、状態は変わらなかった。 */
  | "unchanged"
  /** CLIの一覧に無いタスク。CLIで読み直す必要がある。 */
  | "unknown"
  /** ブリッジとの接続が(再)開した。CLIで読み直す必要がある。 */
  | "connected"
  /** 接続中のhello。 */
  | "alive";

interface PushedState {
  state: OrcaAgentState;
  receivedAt: number;
}

/** CLIの一覧とプッシュされた状態を重ね合わせる。 */
export class OrcaPushOverlay {
  #baseline: OrcaAgent[] | undefined;
  #pushed = new Map<string, PushedState>();
  /** CLIの一覧に無かったpaneKeyと、それで読み直しを頼んだ時刻。 */
  #unknownAt = new Map<string, number>();
  #lastMessageAt: number | undefined;

  /** ブリッジから最近届いているか。届いている間はCLIのポーリングを減らせる。 */
  isActive(now = Date.now()): boolean {
    return this.#lastMessageAt !== undefined && now - this.#lastMessageAt < ORCA_PUSH_STALE_MS;
  }

  /**
   * CLIで読んだ一覧を土台にする。`undefined` はOrcaが使えないことを表す。
   * `readAt` より前に届いた状態はCLIの結果にすでに含まれているので、CLIを正とする。
   */
  setBaseline(agents: OrcaAgent[] | undefined, readAt = Date.now()): void {
    this.#baseline = agents;
    if (!agents) {
      this.#pushed.clear();
      return;
    }
    // CLIの一覧に無くなったタスク、CLIの読み取りより前の上書きは捨てる。
    const byPane = new Map(agents.flatMap((agent) => (agent.paneKey ? [[agent.paneKey, agent] as const] : [])));
    for (const [paneKey, pushed] of this.#pushed) {
      const agent = byPane.get(paneKey);
      if (!agent || agent.updatedAt >= pushed.receivedAt || pushed.receivedAt < readAt - BASELINE_MARGIN_MS) {
        this.#pushed.delete(paneKey);
      }
    }
  }

  apply(message: OrcaPushMessage, now = Date.now()): OrcaPushResult {
    const wasActive = this.isActive(now);
    this.#lastMessageAt = now;
    if (message.type === "hello") return wasActive ? "alive" : "connected";
    const agent = this.#baseline?.find((candidate) => candidate.paneKey === message.paneKey);
    if (!agent) {
      if (!wasActive) return "connected";
      // Claude/Codex以外のエージェントや別ホストのタスクはCLIの一覧から除かれるため、
      // そのイベントのたびにCLIを読まないよう、同じpaneKeyでは照合間隔に1回だけ読み直す。
      const askedAt = this.#unknownAt.get(message.paneKey);
      if (askedAt !== undefined && now - askedAt < ORCA_PUSH_RECONCILE_MS) return "unchanged";
      this.#unknownAt.set(message.paneKey, now);
      for (const [paneKey, at] of this.#unknownAt) {
        if (now - at >= ORCA_PUSH_RECONCILE_MS) this.#unknownAt.delete(paneKey);
      }
      return "unknown";
    }
    const current = this.#pushed.get(message.paneKey);
    const currentAt = current?.receivedAt ?? agent.updatedAt;
    if (message.receivedAt < currentAt) return wasActive ? "unchanged" : "connected";
    // 状態が同じなら並び順を動かさない(CLIの照合に任せる)。
    if ((current?.state ?? agent.state) === message.state) return wasActive ? "unchanged" : "connected";
    this.#pushed.set(message.paneKey, { state: message.state, receivedAt: message.receivedAt });
    return wasActive ? "changed" : "connected";
  }

  /** CLIの一覧に、プッシュされた新しい状態を重ねたもの。 */
  agents(): OrcaAgent[] | undefined {
    return this.#baseline?.map((agent) => {
      const pushed = agent.paneKey ? this.#pushed.get(agent.paneKey) : undefined;
      return pushed && pushed.receivedAt > agent.updatedAt
        ? { ...agent, state: pushed.state, updatedAt: pushed.receivedAt }
        : agent;
    });
  }
}
