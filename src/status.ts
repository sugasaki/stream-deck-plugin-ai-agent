import path from "node:path";

import { ORCA_SESSION_PREFIX } from "./orca";

export type StatusKind = "offline" | "ready" | "working" | "attention" | "done" | "error";
export type AgentKind = "claude" | "codex";
export type AttentionReason = "completion" | "input" | "permission";

export const DISPLAY_SESSION_COUNT = 13;

export type HookPayload = Record<string, unknown> & {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  notification_type?: string;
  agent_id?: string;
  last_assistant_message?: string;
  transcript_path?: string;
};

export interface SessionStatus {
  sessionId: string;
  agent: AgentKind;
  originator?: string;
  attentionReason?: AttentionReason;
  completionAlertDismissed?: boolean;
  kind: StatusKind;
  project: string;
  task: string;
  detail: string;
  startedAt: number;
  updatedAt: number;
  /** Orcaのセッション識別子。Orca由来のタスクと、Orca内で動くフック由来のタスクの両方が持つ。 */
  orcaSessionId?: string;
  orcaPaneKey?: string;
  orcaKind?: "chat" | "terminal";
  orcaWorktreeId?: string;
}

export interface HookOrigin {
  orcaSessionId?: string;
  orcaPaneKey?: string;
}

export interface StatusSnapshot extends SessionStatus {
  scope: AgentKind | "all";
  slot?: number;
  label?: string;
  activeSessions: number;
  elapsedMs: number;
}

const PRIORITY: Record<StatusKind, number> = {
  attention: 60,
  error: 50,
  working: 40,
  done: 30,
  ready: 20,
  offline: 10
};

const TOOL_LABELS: Record<string, string> = {
  Agent: "サブタスク実行",
  AskUserQuestion: "回答待ち",
  Bash: "コマンド実行",
  Edit: "ファイル編集",
  EnterPlanMode: "計画を作成",
  ExitPlanMode: "計画の確認待ち",
  Glob: "ファイル検索",
  Grep: "コード検索",
  NotebookEdit: "Notebook編集",
  Read: "ファイル確認",
  Skill: "スキル実行",
  Task: "サブタスク実行",
  TodoWrite: "タスク整理",
  WebFetch: "Web確認",
  WebSearch: "Web検索",
  Write: "ファイル作成"
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function projectName(cwd: unknown): string {
  const value = asString(cwd);
  if (!value) return "Claude Code";
  return path.basename(value) || "Claude Code";
}

export function toolLabel(toolName: unknown): string {
  const value = asString(toolName);
  if (!value) return "処理中";
  if (TOOL_LABELS[value]) return TOOL_LABELS[value];
  if (value.startsWith("mcp__")) {
    const parts = value.split("__");
    return parts.at(-1)?.replaceAll("_", " ") || "MCPツール";
  }
  return value.replaceAll("_", " ");
}

function taskTitle(prompt: unknown, fallback: string): string {
  const value = asString(prompt);
  if (!value) return fallback;
  const oneLine = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[/#>*_`\-\s]+/, "")
    .trim();
  if (!oneLine) return fallback;
  return [...oneLine].slice(0, 80).join("");
}

function isInputTool(toolName: unknown): boolean {
  const value = asString(toolName);
  return value === "AskUserQuestion" || value === "request_user_input" || value === "RequestUserInput";
}

function asksForAnswer(message: unknown): boolean {
  const value = asString(message)?.trim();
  if (!value) return false;
  return /[?？](?:[\s）)」』】]*)$/.test(value) || /(教えて|選んで|回答して|確認してください|どちらにしますか)/.test(value);
}

function detectedAgent(payload: HookPayload): AgentKind {
  return asString(payload.model) ? "codex" : "claude";
}

/** フックのペイロードが表すタスクの、ストア上の識別子。 */
export function hookSessionKey(payload: HookPayload, source?: AgentKind): string {
  return sessionKey(payload, source ?? detectedAgent(payload));
}

function sessionKey(payload: HookPayload, agent: AgentKind): string {
  return `${agent}:${asString(payload.session_id) ?? "default"}`;
}

function isOrcaSession(session: SessionStatus): boolean {
  return session.sessionId.startsWith(ORCA_SESSION_PREFIX);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

export class StatusStore {
  readonly #sessions = new Map<string, SessionStatus>();
  #orcaActive = false;
  #orcaSessionIds = new Set<string>();
  #orcaPaneKeys = new Set<string>();

  syncAgentSessions(agent: AgentKind, sessions: SessionStatus[]): boolean {
    return this.#syncGroup(
      (session) => session.agent === agent && !isOrcaSession(session),
      sessions
    );
  }

  /**
   * Orcaの一覧を正としてOrca由来のタスクを同期する。
   * `undefined` はOrcaが使えないことを表し、従来のフック・Codex監視の表示に戻す。
   */
  syncOrcaSessions(sessions: SessionStatus[] | undefined): boolean {
    if (!sessions) {
      const changed = this.#orcaActive;
      this.#orcaActive = false;
      this.#orcaSessionIds = new Set();
      this.#orcaPaneKeys = new Set();
      return changed;
    }
    const wasActive = this.#orcaActive;
    this.#orcaActive = true;
    this.#orcaSessionIds = new Set(sessions.flatMap((session) => session.orcaSessionId ?? []));
    this.#orcaPaneKeys = new Set(sessions.flatMap((session) => session.orcaPaneKey ?? []));
    const merged = sessions.map((session) => this.#mergeOrcaSession(session));
    return this.#syncGroup(isOrcaSession, merged) || !wasActive;
  }

  #mergeOrcaSession(session: SessionStatus): SessionStatus {
    const previous = this.#sessions.get(session.sessionId);
    const hookSession = [...this.#sessions.values()].find(
      (candidate) =>
        !isOrcaSession(candidate) &&
        candidate.agent === session.agent &&
        ((session.orcaSessionId !== undefined && candidate.orcaSessionId === session.orcaSessionId) ||
          (session.orcaPaneKey !== undefined && candidate.orcaPaneKey === session.orcaPaneKey))
    );
    const genericTask = session.task === session.project;
    const task = genericTask && hookSession && hookSession.task !== hookSession.project
      ? hookSession.task
      : session.task;
    const detail = session.kind === "working" && hookSession?.kind === "working"
      ? hookSession.detail
      : session.detail;
    const startedAt = previous?.kind === session.kind
      ? previous.startedAt
      : session.kind === "working" && hookSession?.kind === "working"
        ? hookSession.startedAt
        : session.startedAt;
    return { ...session, task, detail, startedAt };
  }

  #isVisible(session: SessionStatus): boolean {
    if (isOrcaSession(session)) return this.#orcaActive;
    if (!this.#orcaActive) return true;
    if (session.orcaSessionId !== undefined && this.#orcaSessionIds.has(session.orcaSessionId)) return false;
    if (session.orcaPaneKey !== undefined && this.#orcaPaneKeys.has(session.orcaPaneKey)) return false;
    if (session.agent === "codex" && session.originator?.toLowerCase().startsWith("orca")) return false;
    return true;
  }

  #visibleSessions(): SessionStatus[] {
    return [...this.#sessions.values()].filter((session) => this.#isVisible(session));
  }

  #syncGroup(belongs: (session: SessionStatus) => boolean, sessions: SessionStatus[]): boolean {
    const incoming = new Set(sessions.map((session) => session.sessionId));
    let changed = false;

    for (const [id, session] of this.#sessions) {
      if (belongs(session) && !incoming.has(id)) {
        this.#sessions.delete(id);
        changed = true;
      }
    }

    for (const session of sessions) {
      const previous = this.#sessions.get(session.sessionId);
      const sameGroup = previous !== undefined && belongs(previous);
      const acknowledged =
        sameGroup &&
        previous.kind === "ready" &&
        session.kind === "attention" &&
        previous.updatedAt >= session.updatedAt;
      const preserveDismissedAlert =
        sameGroup &&
        previous.attentionReason === "completion" &&
        previous.completionAlertDismissed === true &&
        session.attentionReason === "completion" &&
        previous.updatedAt >= session.updatedAt;
      const next = acknowledged
        ? {
            ...session,
            kind: "ready" as const,
            detail: "確認済み",
            attentionReason: undefined,
            completionAlertDismissed: undefined,
            startedAt: previous.startedAt,
            updatedAt: previous.updatedAt
          }
        : preserveDismissedAlert
          ? { ...session, completionAlertDismissed: true }
          : session;
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        this.#sessions.set(session.sessionId, next);
        changed = true;
      }
    }
    return changed;
  }

  restore(sessions: SessionStatus[], now = Date.now()): void {
    for (const session of sessions) {
      if (
        !session ||
        typeof session.sessionId !== "string" ||
        (session.agent !== "claude" && session.agent !== "codex") ||
        !Object.hasOwn(PRIORITY, session.kind) ||
        typeof session.project !== "string" ||
        typeof session.task !== "string" ||
        typeof session.detail !== "string" ||
        typeof session.startedAt !== "number" ||
        typeof session.updatedAt !== "number" ||
        (session.originator !== undefined && typeof session.originator !== "string") ||
        (session.attentionReason !== undefined &&
          !["completion", "input", "permission"].includes(session.attentionReason)) ||
        (session.completionAlertDismissed !== undefined &&
          typeof session.completionAlertDismissed !== "boolean") ||
        !isOptionalString(session.orcaSessionId) ||
        !isOptionalString(session.orcaPaneKey) ||
        !isOptionalString(session.orcaWorktreeId) ||
        (session.orcaKind !== undefined && session.orcaKind !== "chat" && session.orcaKind !== "terminal")
      ) {
        continue;
      }
      const attentionReason = session.kind === "attention" && session.attentionReason === undefined &&
          ["返信を確認してください", "回答してください"].includes(session.detail)
        ? "completion" as const
        : session.attentionReason;
      this.#sessions.set(session.sessionId, { ...session, attentionReason });
    }
    this.#expire(now);
  }

  export(): SessionStatus[] {
    return [...this.#sessions.values()];
  }

  /** フックが送らなかったOrcaの識別子を後から補う。既にある値は上書きしない。 */
  setSessionOrigin(sessionId: string, origin: HookOrigin): boolean {
    const previous = this.#sessions.get(sessionId);
    if (!previous || isOrcaSession(previous)) return false;
    const next = { ...previous };
    if (next.orcaSessionId === undefined && origin.orcaSessionId) next.orcaSessionId = origin.orcaSessionId;
    if (next.orcaPaneKey === undefined && origin.orcaPaneKey) next.orcaPaneKey = origin.orcaPaneKey;
    if (next.orcaSessionId === previous.orcaSessionId && next.orcaPaneKey === previous.orcaPaneKey) return false;
    this.#sessions.set(sessionId, next);
    return true;
  }

  updateSessionTask(sessionId: string, task: string): boolean {
    const previous = this.#sessions.get(sessionId);
    if (!previous) return false;
    const nextTask = taskTitle(task, previous.task);
    if (nextTask === previous.task) return false;
    this.#sessions.set(sessionId, { ...previous, task: nextTask });
    return true;
  }

  applyHook(
    payload: HookPayload,
    now = Date.now(),
    agent = detectedAgent(payload),
    origin: HookOrigin = {}
  ): boolean {
    const event = asString(payload.hook_event_name);
    if (!event || asString(payload.agent_id)) return false;

    const id = sessionKey(payload, agent);
    const previous = this.#sessions.get(id);
    const project = projectName(payload.cwd ?? previous?.project);
    const startedAt = previous?.startedAt ?? now;
    const current: SessionStatus = {
      sessionId: id,
      agent,
      kind: previous?.kind ?? "ready",
      project,
      task: previous?.task ?? project,
      detail: previous?.detail ?? "待機中",
      startedAt,
      updatedAt: now,
      originator: previous?.originator,
      orcaSessionId: origin.orcaSessionId ?? previous?.orcaSessionId,
      orcaPaneKey: origin.orcaPaneKey ?? previous?.orcaPaneKey
    };
    if (current.originator === undefined) delete current.originator;
    if (current.orcaSessionId === undefined) delete current.orcaSessionId;
    if (current.orcaPaneKey === undefined) delete current.orcaPaneKey;

    switch (event) {
      case "SessionStart":
        current.kind = "ready";
        current.detail = "セッション開始";
        current.startedAt = now;
        break;
      case "UserPromptSubmit":
        current.kind = "working";
        current.detail = "考えています";
        current.task = taskTitle(payload.prompt, project);
        current.startedAt = now;
        break;
      case "PreToolUse":
        current.kind = isInputTool(payload.tool_name) ? "attention" : "working";
        current.detail = isInputTool(payload.tool_name) ? "回答待ち" : toolLabel(payload.tool_name);
        current.attentionReason = isInputTool(payload.tool_name) ? "input" : undefined;
        break;
      case "PermissionRequest":
        current.kind = "attention";
        current.detail = `許可: ${toolLabel(payload.tool_name)}`;
        current.attentionReason = "permission";
        break;
      case "PostToolUse":
        current.kind = "working";
        current.detail = "処理を継続中";
        break;
      case "PostToolUseFailure":
        current.kind = "error";
        current.detail = `${toolLabel(payload.tool_name)}でエラー`;
        break;
      case "Notification": {
        const type = asString(payload.notification_type);
        if (
          type === "idle_prompt" &&
          previous?.kind === "attention" &&
          previous.attentionReason === "completion"
        ) {
          return false;
        }
        if (type === "auth_success") {
          current.kind = "ready";
          current.detail = "認証完了";
        } else {
          current.kind = "attention";
          current.detail = type === "permission_prompt" ? "許可待ち" : "入力待ち";
          current.attentionReason = type === "permission_prompt" ? "permission" : "input";
        }
        break;
      }
      case "Stop":
        current.kind = "attention";
        current.detail = asksForAnswer(payload.last_assistant_message) ? "回答してください" : "返信を確認してください";
        current.attentionReason = "completion";
        break;
      case "StopFailure":
        current.kind = "error";
        current.detail = "応答を完了できませんでした";
        break;
      case "SessionEnd":
        current.kind = "offline";
        current.detail = "セッション終了";
        break;
      default:
        return false;
    }

    this.#sessions.set(id, current);
    return true;
  }

  acknowledge(now = Date.now(), agent?: AgentKind): void {
    const selected = this.#select(now, agent);
    if (!selected) return;
    this.acknowledgeSession(selected.sessionId, now);
  }

  acknowledgeSession(sessionId: string, _now = Date.now()): boolean {
    const selected = this.#sessions.get(sessionId);
    if (!selected || selected.kind !== "attention") return false;
    this.#sessions.set(selected.sessionId, {
      ...selected,
      kind: "ready",
      detail: "確認済み",
      attentionReason: undefined,
      completionAlertDismissed: undefined
    });
    return true;
  }

  dismissCompletionAlert(sessionId: string): boolean {
    const selected = this.#sessions.get(sessionId);
    if (
      !selected ||
      selected.kind !== "attention" ||
      selected.attentionReason !== "completion" ||
      selected.completionAlertDismissed
    ) {
      return false;
    }
    this.#sessions.set(sessionId, { ...selected, completionAlertDismissed: true });
    return true;
  }

  dismissCompletionAlerts(agent?: AgentKind): boolean {
    let changed = false;
    for (const session of this.#visibleSessions()) {
      if (
        (agent === undefined || session.agent === agent) &&
        session.kind === "attention" &&
        session.attentionReason === "completion" &&
        !session.completionAlertDismissed
      ) {
        this.#sessions.set(session.sessionId, { ...session, completionAlertDismissed: true });
        changed = true;
      }
    }
    return changed;
  }

  snapshot(now = Date.now(), agent?: AgentKind): StatusSnapshot {
    this.#expire(now);
    const selected = this.#select(now, agent);
    if (!selected) {
      return {
        sessionId: "none",
        agent: agent ?? "claude",
        kind: "ready",
        project: agent === "codex" ? "Codex" : agent === "claude" ? "Claude Code" : "AI Agents",
        task: "確認待ちはありません",
        detail: "新しい返信なし",
        startedAt: now,
        updatedAt: now,
        scope: agent ?? "all",
        label: "待ちなし",
        activeSessions: 0,
        elapsedMs: 0
      };
    }

    const activeSessions = this.#visibleSessions().filter(
      (session) =>
        (!agent || session.agent === agent) && ["working", "attention", "error"].includes(session.kind)
    ).length;
    const end = ["done", "error", "offline"].includes(selected.kind) ? selected.updatedAt : now;
    return {
      ...selected,
      scope: agent ?? "all",
      activeSessions,
      elapsedMs: Math.max(0, end - selected.startedAt)
    };
  }

  summarySnapshot(now = Date.now(), agent?: AgentKind): StatusSnapshot {
    this.#expire(now);
    const active = this.#visibleSessions().filter(
      (session) =>
        (!agent || session.agent === agent) && ["working", "attention", "error"].includes(session.kind)
    );
    const counts = {
      attention: active.filter((session) => session.kind === "attention").length,
      error: active.filter((session) => session.kind === "error").length,
      working: active.filter((session) => session.kind === "working").length
    };
    const kind: StatusKind = counts.attention > 0
      ? "attention"
      : counts.error > 0
        ? "error"
        : counts.working > 0
          ? "working"
          : "ready";
    const latestAttentionAt = active
      .filter((session) => session.kind === "attention")
      .reduce((latest, session) => Math.max(latest, session.updatedAt), 0);
    const attentionSessions = active
      .filter((session) => session.kind === "attention")
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const latestUnseenCompletion = attentionSessions.find(
      (session) => session.attentionReason === "completion" && !session.completionAlertDismissed
    );
    const latestNonCompletionAttention = attentionSessions.find(
      (session) => session.attentionReason !== "completion"
    );

    return {
      sessionId: `summary:${agent ?? "all"}`,
      agent: agent ?? "claude",
      kind,
      project: agent === "codex" ? "Codex" : agent === "claude" ? "Claude Code" : "AI Agents",
      task: `作業中 ${counts.working}`,
      detail: `${active.length}件を監視中`,
      startedAt: now,
      updatedAt: latestUnseenCompletion?.updatedAt ?? (latestAttentionAt || now),
      scope: agent ?? "all",
      label: `確認待ち ${counts.attention}`,
      activeSessions: active.length,
      elapsedMs: 0,
      attentionReason: latestUnseenCompletion ? "completion" : latestNonCompletionAttention?.attentionReason
    };
  }

  sessionSnapshot(slot: number, now = Date.now(), agent?: AgentKind): StatusSnapshot {
    this.#expire(now);
    const sessions = this.#ordered(agent);
    const selected = sessions[slot];
    if (!selected) {
      return {
        sessionId: `empty:${slot}`,
        agent: agent ?? "claude",
        kind: "offline",
        project: agent === "codex" ? "Codex" : agent === "claude" ? "Claude Code" : "タスク",
        task: "表示なし",
        detail: "実行中セッションなし",
        startedAt: now,
        updatedAt: now,
        scope: agent ?? "all",
        slot,
        label: "空き",
        activeSessions: sessions.filter((session) => ["working", "attention", "error"].includes(session.kind)).length,
        elapsedMs: 0
      };
    }

    const end = ["done", "error", "offline"].includes(selected.kind) ? selected.updatedAt : now;
    return {
      ...selected,
      scope: agent ?? "all",
      slot,
      activeSessions: sessions.filter((session) => ["working", "attention", "error"].includes(session.kind)).length,
      elapsedMs: Math.max(0, end - selected.startedAt)
    };
  }

  /** 表示対象のうち、作業中・確認待ち・エラーのタスク(更新の新しい順)。確認待ちキューが使う。 */
  activeSessions(now = Date.now()): SessionStatus[] {
    this.#expire(now);
    return this.#ordered();
  }

  #select(now: number, agent?: AgentKind): SessionStatus | undefined {
    this.#expire(now);
    return this.#ordered(agent)[0];
  }

  #ordered(agent?: AgentKind): SessionStatus[] {
    return this.#visibleSessions()
      .filter(
        (session) =>
          (!agent || session.agent === agent) && ["working", "attention", "error"].includes(session.kind)
      )
      .sort(
        (left, right) => right.updatedAt - left.updatedAt || right.sessionId.localeCompare(left.sessionId)
      );
  }

  #expire(now: number): void {
    for (const [id, session] of this.#sessions) {
      const age = now - session.updatedAt;
      if (age > 8 * 60 * 60 * 1000) {
        this.#sessions.delete(id);
      } else if (session.kind === "done" && age > 10 * 60 * 1000) {
        this.#sessions.set(id, { ...session, kind: "ready", detail: "待機中", updatedAt: now });
      } else if (session.kind === "offline" && age > 60 * 1000) {
        this.#sessions.delete(id);
      }
    }
  }
}
