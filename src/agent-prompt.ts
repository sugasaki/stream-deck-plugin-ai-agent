import { ORCA_SESSION_PREFIX } from "./orca";
import type { AttentionReason, HookPayload, SessionStatus } from "./status";
import { toolLabel } from "./status";

/**
 * エージェントがユーザーに応答を求めている内容(許可を求めるコマンド、質問、最後の返信)。
 *
 * 会話本文とツール入力を含むので、メモリ上にだけ置く。
 * `SessionStatus` には入れず(状態ファイルへ保存されるため)、ログにも出さない。
 */
export interface AgentPrompt {
  kind: "permission" | "question" | "message";
  /** 許可を求めているツール名など。 */
  heading?: string;
  text: string;
  /** 質問の選択肢。 */
  options?: string[];
}

/** 表示に使うだけなので、長すぎる本文は切る(キーに出せるのはせいぜい数百文字)。 */
const MAX_TEXT = 400;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ").trim() || undefined;
  return undefined;
}

function clip(value: string, max = MAX_TEXT): string {
  const characters = [...value];
  return characters.length > max ? `${characters.slice(0, max - 1).join("").trimEnd()}…` : value;
}

/** Markdownの記号を落として、キーで読める平文にする。段落の区切り(改行)は残す。 */
export function plainText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/^```.*$/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "・")
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, "")
    .replace(/\|/g, " ")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const ASKS = /[?？](?:[\s）)」』】]*)$|(教えて|選んで|回答して|確認してください|どちらにしますか|よろしいですか|しますか)/;

/**
 * 返信のうち、ユーザーに向けた部分を抜き出す。
 * 質問で終わる段落があればそこから、無ければ最後の段落(短ければ1つ前も)を使う。
 */
export function excerptMessage(message: string): string {
  const paragraphs = plainText(message).split(/\n\n+/).map((paragraph) => paragraph.trim()).filter(Boolean);
  if (paragraphs.length === 0) return "";
  let start = paragraphs.length - 1;
  const asking = paragraphs.findLastIndex((paragraph) => paragraph.split("\n").some((line) => ASKS.test(line.trim())));
  if (asking >= 0) start = asking;
  else if ([...paragraphs[start]!].length < 60 && start > 0) start--;
  return clip(paragraphs.slice(start).join("\n"));
}

/** 見出しには短いツール名をそのまま使う(BashやEditのほうが、訳語より短く見慣れている)。 */
export function toolHeading(toolName: unknown): string | undefined {
  if (typeof toolName !== "string" || !toolName) return undefined;
  if (toolName.startsWith("mcp__")) return toolName.split("__").at(-1)?.replaceAll("_", " ") || toolLabel(toolName);
  return toolName;
}

function shortPath(value: string): string {
  const parts = value.split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : value;
}

/** 許可を求められているツールの入力から、何をしようとしているかを1つ取り出す。 */
export function describeToolInput(input: unknown): string {
  const fields = record(input);
  if (!fields) return "";
  const command = text(fields.command) ?? text(fields.cmd);
  if (command) return clip(command);
  const file = text(fields.file_path) ?? text(fields.notebook_path) ?? text(fields.path);
  if (file) return shortPath(file);
  const target = text(fields.url) ?? text(fields.query) ?? text(fields.pattern) ?? text(fields.description) ?? text(fields.prompt);
  if (target) return clip(target);
  for (const value of Object.values(fields)) {
    const candidate = text(value);
    if (candidate && candidate.length <= 200) return candidate;
  }
  return "";
}

function questionPrompt(input: unknown): AgentPrompt | undefined {
  const questions = record(input)?.questions;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const first = record(questions[0]);
  const question = text(first?.question);
  if (!question) return undefined;
  const options = Array.isArray(first?.options)
    ? first.options.map((option) => text(record(option)?.label) ?? text(option)).filter((label): label is string => Boolean(label))
    : [];
  const more = questions.length > 1 ? `\n(ほか${questions.length - 1}問)` : "";
  return { kind: "question", text: clip(`${plainText(question)}${more}`), options: options.slice(0, 6) };
}

/**
 * フック1件で、応答を求める内容がどう変わるか。
 * 戻り値: 新しい内容 / `null` は消す / `undefined` は変えない。
 */
export function promptFromHook(payload: HookPayload): AgentPrompt | null | undefined {
  const event = typeof payload.hook_event_name === "string" ? payload.hook_event_name : undefined;
  const toolName = payload.tool_name;
  switch (event) {
    case "PermissionRequest":
      if (toolName === "AskUserQuestion") return questionPrompt(payload.tool_input) ?? undefined;
      return { kind: "permission", heading: toolHeading(toolName), text: describeToolInput(payload.tool_input) };
    case "PreToolUse":
      if (toolName === "AskUserQuestion" || toolName === "request_user_input") {
        return questionPrompt(payload.tool_input) ?? undefined;
      }
      return null;
    case "Notification":
      // 「許可を求めています」程度の通知文。より詳しい内容が既にあれば、そちらを残す(呼び出し側で判断)。
      return undefined;
    case "Stop": {
      const message = text(payload.last_assistant_message);
      return message ? { kind: "message", text: excerptMessage(message) } : null;
    }
    case "SessionStart":
    case "UserPromptSubmit":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "StopFailure":
    case "SessionEnd":
      return null;
    default:
      return undefined;
  }
}

/** Notificationの通知文。ほかに内容が無いときだけ使う。 */
export function promptFromNotification(payload: HookPayload): AgentPrompt | undefined {
  const message = text(payload.message);
  if (!message || payload.notification_type === "auth_success") return undefined;
  return {
    kind: payload.notification_type === "permission_prompt" ? "permission" : "question",
    text: clip(plainText(message))
  };
}

/** `orca agent read --json` の結果から、応答を求める内容を作る。 */
export function promptFromOrcaRead(response: unknown, reason: AttentionReason): AgentPrompt | undefined {
  const result = record(record(response)?.result);
  const entries = Array.isArray(result?.entries) ? result.entries.map(record) : [];
  const message = entries.findLast((entry) => entry?.kind === "message" && entry.role === "assistant" && text(entry.text));
  const body = message ? excerptMessage(text(message.text)!) : "";
  if (reason === "permission") {
    const tool = entries.findLast((entry) => entry?.kind === "tool" && typeof entry.name === "string");
    return { kind: "permission", heading: tool ? toolHeading(tool.name) : undefined, text: body };
  }
  if (!body) return undefined;
  return { kind: reason === "input" ? "question" : "message", text: body };
}

interface Remembered {
  prompt: AgentPrompt;
  /** Orcaから読んだものは、読んだ時点のタスク更新時刻。タスクが更新されたら読み直す。 */
  updatedAt?: number;
}

/**
 * タスクごとの「応答を求める内容」。メモリ上だけに置き、プラグインを再起動すると消える。
 */
export class PromptMemory {
  readonly #hooks = new Map<string, AgentPrompt>();
  readonly #orca = new Map<string, Remembered>();
  /** Orca上で動くフック由来のタスクを、OrcaのセッションIDからも引けるようにする。 */
  readonly #aliases = new Map<string, string>();

  applyHook(sessionKey: string, payload: HookPayload, orcaSessionId?: string): boolean {
    // サブエージェントの動きでは、親タスクが求めている内容を変えない。
    if (typeof payload.agent_id === "string" && payload.agent_id) return false;
    if (orcaSessionId) this.#aliases.set(orcaSessionId, sessionKey);
    const next = promptFromHook(payload);
    if (next === null) return this.#hooks.delete(sessionKey);
    if (next) {
      this.#hooks.set(sessionKey, next);
      return true;
    }
    if (payload.hook_event_name === "Notification" && !this.#hooks.has(sessionKey)) {
      const notice = promptFromNotification(payload);
      if (notice) {
        this.#hooks.set(sessionKey, notice);
        return true;
      }
    }
    return false;
  }

  get(session: SessionStatus): AgentPrompt | undefined {
    if (session.kind !== "attention") return undefined;
    const hook = this.#hooks.get(session.sessionId) ??
      (session.orcaSessionId ? this.#hooks.get(this.#aliases.get(session.orcaSessionId) ?? "") : undefined);
    if (hook) return hook;
    const orca = this.#orca.get(session.sessionId);
    return orca && orca.updatedAt === session.updatedAt ? orca.prompt : undefined;
  }

  /** Orcaから読み直す必要があるか(フックの内容も、同じ更新時刻で読んだ内容も無い)。 */
  needsOrcaRead(session: SessionStatus): boolean {
    if (session.kind !== "attention" || !session.orcaSessionId) return false;
    if (this.get(session)) return false;
    return this.#orca.get(session.sessionId)?.updatedAt !== session.updatedAt;
  }

  setOrca(session: SessionStatus, prompt: AgentPrompt | undefined): void {
    this.#orca.set(session.sessionId, { prompt: prompt ?? { kind: "message", text: "" }, updatedAt: session.updatedAt });
  }

  /** ストアから消えたタスクの内容を捨てる。 */
  retain(sessions: readonly SessionStatus[]): void {
    const keep = new Set(sessions.map((session) => session.sessionId));
    for (const key of this.#orca.keys()) if (!keep.has(key)) this.#orca.delete(key);
    for (const key of this.#hooks.keys()) if (!keep.has(key)) this.#hooks.delete(key);
    for (const [orcaSessionId, key] of this.#aliases) {
      if (!keep.has(key) && !keep.has(`${ORCA_SESSION_PREFIX}${orcaSessionId}`)) this.#aliases.delete(orcaSessionId);
    }
  }
}
