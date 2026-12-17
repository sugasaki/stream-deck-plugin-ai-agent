import {
  action,
  type KeyDownEvent,
  type KeyUpEvent,
  SingletonAction,
  type WillAppearEvent,
  type WillDisappearEvent
} from "@elgato/streamdeck";

import { type AgentPrompt, PromptMemory } from "./agent-prompt";
import { AttentionQueue, type QueueView } from "./attention-queue";
import {
  renderSkipKey,
  renderTileQuadrant,
  renderUpNextKey,
  renderWorkingKey,
  tileContent,
  type TileQuadrant
} from "./queue-render";
import { SESSION_LONG_PRESS_MS } from "./session-press";
import type { SessionAppActivator } from "./session-app";
import type { SessionStatus, StatusStore } from "./status";

/** Orcaのタスクについて、応答を求める内容を読み出す。 */
export type OrcaPromptReader = (session: SessionStatus) => Promise<AgentPrompt | undefined>;

/** 確認待ちキュー型のアクションが共有するもの。 */
export class QueueContext {
  readonly queue = new AttentionQueue();
  readonly #reading = new Set<string>();

  constructor(
    readonly store: StatusStore,
    readonly activator: SessionAppActivator,
    readonly onChange: () => void,
    readonly prompts = new PromptMemory(),
    private readonly readOrcaPrompt?: OrcaPromptReader
  ) {}

  view(now = Date.now()): QueueView {
    return this.queue.view(this.store.activeSessions(now));
  }

  /**
   * タスクの「応答を求める内容」。フックで届いたものが無いOrcaのタスクは、
   * 表示するときに1回だけOrcaから読み、読み終わるまでは `undefined` を返す。
   */
  promptFor(session: SessionStatus | undefined): AgentPrompt | undefined {
    if (!session) return undefined;
    const prompt = this.prompts.get(session);
    if (prompt || !this.readOrcaPrompt || !this.prompts.needsOrcaRead(session)) return prompt;
    const key = `${session.sessionId}@${session.updatedAt}`;
    if (this.#reading.has(key)) return undefined;
    this.#reading.add(key);
    void this.readOrcaPrompt(session)
      .then((read) => this.prompts.setOrca(session, read))
      // 読めなければ空の内容として覚え、同じ更新時刻のあいだは読み直さない。
      .catch(() => this.prompts.setOrca(session, undefined))
      .finally(() => this.#reading.delete(key));
    return undefined;
  }
}

/**
 * キューのキーの共通部分。押した瞬間に対象のタスクを決めておき、離したときに
 * 短押し(移動)か0.8秒以上の長押し(確認済み)かを判断する。
 */
abstract class QueueAction extends SingletonAction {
  readonly #pressed = new Map<string, { session: SessionStatus | undefined; at: number }>();

  constructor(protected readonly context: QueueContext) {
    super();
  }

  /** このキーが表す画像。 */
  protected abstract render(view: QueueView, now: number): string;

  /** 押したときの対象。無ければ押しても何もしない。 */
  protected target(_view: QueueView): SessionStatus | undefined {
    return undefined;
  }

  override onWillAppear(ev: WillAppearEvent): Promise<void> {
    const now = Date.now();
    return ev.action.setImage(this.render(this.context.view(now), now));
  }

  override onKeyDown(ev: KeyDownEvent): void {
    this.#pressed.set(ev.action.id, { session: this.target(this.context.view()), at: Date.now() });
  }

  override async onKeyUp(ev: KeyUpEvent): Promise<void> {
    const press = this.#pressed.get(ev.action.id);
    this.#pressed.delete(ev.action.id);
    if (!press) return;
    const long = Date.now() - press.at >= SESSION_LONG_PRESS_MS;
    const handled = await this.press(press.session, long);
    if (handled) await ev.action.showOk();
    else await ev.action.showAlert();
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.#pressed.delete(ev.action.id);
  }

  /** 既定: 短押しで移動、確認待ちの長押しで確認済み。 */
  protected async press(session: SessionStatus | undefined, long: boolean): Promise<boolean> {
    if (!session) return false;
    const { store, activator, onChange } = this.context;
    if (long && session.kind === "attention") {
      if (!store.acknowledgeSession(session.sessionId)) return false;
      onChange();
      return true;
    }
    if (store.dismissCompletionAlert(session.sessionId)) onChange();
    return activator.activate(session);
  }

  async refresh(view: QueueView, now = Date.now()): Promise<void> {
    const image = this.render(view, now);
    await Promise.all([...this.actions].map((visibleAction) => visibleAction.setImage(image)));
  }
}

abstract class QueueHeadAction extends QueueAction {
  constructor(context: QueueContext, private readonly quadrant: TileQuadrant) {
    super(context);
  }

  protected render(view: QueueView, now: number): string {
    const head = view.queue[0];
    return renderTileQuadrant(
      tileContent(
        head,
        { position: 1, total: view.queue.length, working: view.working.length },
        now,
        this.context.promptFor(head)
      ),
      this.quadrant
    );
  }

  protected override target(view: QueueView): SessionStatus | undefined {
    return view.queue[0];
  }
}

@action({ UUID: "com.atsu.claude-code-status.queue-head-tl" })
export class QueueHeadTopLeftAction extends QueueHeadAction {
  constructor(context: QueueContext) { super(context, "top-left"); }
}

@action({ UUID: "com.atsu.claude-code-status.queue-head-tr" })
export class QueueHeadTopRightAction extends QueueHeadAction {
  constructor(context: QueueContext) { super(context, "top-right"); }
}

@action({ UUID: "com.atsu.claude-code-status.queue-head-bl" })
export class QueueHeadBottomLeftAction extends QueueHeadAction {
  constructor(context: QueueContext) { super(context, "bottom-left"); }
}

@action({ UUID: "com.atsu.claude-code-status.queue-head-br" })
export class QueueHeadBottomRightAction extends QueueHeadAction {
  constructor(context: QueueContext) { super(context, "bottom-right"); }
}

@action({ UUID: "com.atsu.claude-code-status.queue-skip" })
export class QueueSkipAction extends QueueAction {
  protected render(view: QueueView): string {
    return renderSkipKey(view.queue.length);
  }

  protected override async press(): Promise<boolean> {
    const changed = this.context.queue.skip(this.context.store.activeSessions());
    if (changed) this.context.onChange();
    return changed;
  }
}

@action({ UUID: "com.atsu.claude-code-status.queue-up-next" })
export class QueueUpNextAction extends QueueAction {
  protected render(view: QueueView, now: number): string {
    return renderUpNextKey(view.queue[1], now);
  }

  protected override target(view: QueueView): SessionStatus | undefined {
    return view.queue[1];
  }
}

@action({ UUID: "com.atsu.claude-code-status.queue-working" })
export class QueueWorkingAction extends QueueAction {
  protected render(view: QueueView, now: number): string {
    return renderWorkingKey(view.working, now);
  }

  protected override target(view: QueueView): SessionStatus | undefined {
    return view.working[0];
  }
}

export function createQueueActions(context: QueueContext): QueueAction[] {
  return [
    new QueueHeadTopLeftAction(context),
    new QueueHeadTopRightAction(context),
    new QueueHeadBottomLeftAction(context),
    new QueueHeadBottomRightAction(context),
    new QueueSkipAction(context),
    new QueueUpNextAction(context),
    new QueueWorkingAction(context)
  ];
}

/** すべてのキューのキーを、同じ時点のキューで描き直す。 */
export async function refreshQueueActions(context: QueueContext, actions: readonly QueueAction[], now = Date.now()): Promise<void> {
  const view = context.view(now);
  await Promise.all(actions.map((queueAction) => queueAction.refresh(view, now)));
}
