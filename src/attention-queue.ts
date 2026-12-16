import type { AttentionReason, SessionStatus } from "./status";

/**
 * 確認待ちキュー: 一覧ではなく「次に対応すべき1件」を決める。
 *
 * 1. 許可待ち・入力待ち(エージェントが止まっているもの)を、待ち時間の長い順
 * 2. 続けて返信完了を、新しい順
 * 3. 「次へ」で後回しにしたものは末尾へ。後回しにした順に並ぶので、押し続けると一巡する
 *
 * 作業中タスクの更新では並びが動かない。
 */

const REASON_RANK: Record<AttentionReason, number> = {
  permission: 0,
  input: 1,
  completion: 2
};

interface Skipped {
  /** 後回しにした時点のタスクの更新時刻。タスクが更新されたら後回しを解く。 */
  updatedAt: number;
  skippedAt: number;
}

export interface QueueView {
  /** 確認待ちを対応すべき順に並べたもの。先頭が「次の1件」。 */
  queue: SessionStatus[];
  /** 作業中のタスク(更新の新しい順)。 */
  working: SessionStatus[];
}

function rank(session: SessionStatus): number {
  return REASON_RANK[session.attentionReason ?? "input"];
}

export class AttentionQueue {
  readonly #skipped = new Map<string, Skipped>();

  view(sessions: readonly SessionStatus[]): QueueView {
    const attention = sessions.filter((session) => session.kind === "attention");
    this.#forgetStale(attention);
    const skippedAt = (session: SessionStatus): number | undefined => this.#skipped.get(session.sessionId)?.skippedAt;
    const queue = [...attention].sort((left, right) => {
      const leftSkipped = skippedAt(left);
      const rightSkipped = skippedAt(right);
      if (leftSkipped !== undefined || rightSkipped !== undefined) {
        if (leftSkipped === undefined) return -1;
        if (rightSkipped === undefined) return 1;
        if (leftSkipped !== rightSkipped) return leftSkipped - rightSkipped;
      }
      const byReason = rank(left) - rank(right);
      if (byReason !== 0) return byReason;
      // 止まっているものは長く待っている順、返信完了は新しい順。
      const byTime = rank(left) < REASON_RANK.completion
        ? left.updatedAt - right.updatedAt
        : right.updatedAt - left.updatedAt;
      return byTime || left.sessionId.localeCompare(right.sessionId);
    });
    const working = sessions.filter((session) => session.kind === "working");
    return { queue, working };
  }

  /** 先頭を後回しにする。キューが1件以下なら何もしない。 */
  skip(sessions: readonly SessionStatus[], now = Date.now()): boolean {
    const { queue } = this.view(sessions);
    const head = queue[0];
    if (!head || queue.length < 2) return false;
    // 同じミリ秒に続けて押しても順番が崩れないよう、後回しの時刻は単調に増やす。
    const latest = Math.max(0, ...[...this.#skipped.values()].map((entry) => entry.skippedAt));
    this.#skipped.set(head.sessionId, { updatedAt: head.updatedAt, skippedAt: Math.max(now, latest + 1) });
    return true;
  }

  #forgetStale(attention: readonly SessionStatus[]): void {
    const current = new Map(attention.map((session) => [session.sessionId, session]));
    for (const [sessionId, skipped] of this.#skipped) {
      const session = current.get(sessionId);
      if (!session || session.updatedAt !== skipped.updatedAt) this.#skipped.delete(sessionId);
    }
  }
}
