import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { promisify } from "node:util";

import type { AgentKind, SessionStatus } from "./status";

const execFileAsync = promisify(execFile);

export const ORCA_BUNDLE_ID = "com.stablyai.orca";
export const ORCA_SESSION_PREFIX = "orca:";
const ORCA_CLI_CANDIDATES = [
  "/Applications/Orca.app/Contents/Resources/bin/orca",
  "/usr/local/bin/orca",
  "/opt/homebrew/bin/orca"
];
const MAX_AGE_MS = 8 * 60 * 60 * 1_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;
const SELECTOR_PATTERN = /^[^\u0000-\u001f\u007f]{1,400}$/;

export type OrcaAgentState = "working" | "waiting" | "blocked" | "done";
export type OrcaAgentKind = "chat" | "terminal";

/**
 * Orcaの `agent list` から表示に必要な項目だけを取り出したもの。
 * 会話本文(`lastAssistantMessage`)は意図的に持たない。
 */
export interface OrcaAgent {
  orcaSessionId: string;
  agent: AgentKind;
  kind: OrcaAgentKind;
  state: OrcaAgentState;
  worktreeId: string;
  paneKey?: string;
  workspace: string;
  title: string;
  updatedAt: number;
}

export type OrcaCommandRunner = (args: string[]) => Promise<unknown>;

function oneLine(value: unknown, fallback: string): string {
  const text = typeof value === "string" ? value : "";
  const normalized = text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return [...(normalized || fallback)].slice(0, 80).join("");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Orca CLIの `{ ok, result }` 形式から result を取り出す。 */
export function orcaResult(response: unknown): Record<string, unknown> {
  const envelope = asRecord(response);
  if (!envelope || envelope.ok !== true) throw new Error("Orca CLI returned an error");
  const result = asRecord(envelope.result);
  if (!result) throw new Error("Orca CLI returned no result");
  return result;
}

export function parseOrcaAgents(response: unknown, now = Date.now(), maxAgeMs = MAX_AGE_MS): OrcaAgent[] {
  const result = orcaResult(response);
  if (!Array.isArray(result.agents)) throw new Error("Orca CLI returned no agent list");
  const agents: OrcaAgent[] = [];
  for (const item of result.agents) {
    const entry = asRecord(item);
    if (!entry) continue;
    const agent = entry.agent;
    const kind = entry.kind;
    const state = entry.state;
    const orcaSessionId = entry.orcaSessionId;
    const worktreeId = entry.worktreeId;
    const updatedAt = entry.updatedAt;
    if (agent !== "claude" && agent !== "codex") continue;
    if (kind !== "chat" && kind !== "terminal") continue;
    if (state !== "working" && state !== "waiting" && state !== "blocked" && state !== "done") continue;
    if (entry.hostId !== undefined && entry.hostId !== "local") continue;
    if (typeof orcaSessionId !== "string" || !ID_PATTERN.test(orcaSessionId)) continue;
    if (typeof worktreeId !== "string" || !SELECTOR_PATTERN.test(worktreeId)) continue;
    if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) continue;
    if (now - updatedAt > maxAgeMs) continue;
    const workspace = oneLine(entry.workspace ?? entry.repo, "Orca");
    agents.push({
      orcaSessionId,
      agent,
      kind,
      state,
      worktreeId,
      paneKey: typeof entry.paneKey === "string" && SELECTOR_PATTERN.test(entry.paneKey)
        ? entry.paneKey
        : undefined,
      workspace,
      title: oneLine(entry.title, workspace),
      updatedAt
    });
  }
  return agents;
}

export function orcaSessionFromAgent(agent: OrcaAgent): SessionStatus {
  const base = {
    sessionId: `${ORCA_SESSION_PREFIX}${agent.orcaSessionId}`,
    agent: agent.agent,
    originator: "orca",
    project: agent.workspace,
    task: agent.title,
    startedAt: agent.updatedAt,
    updatedAt: agent.updatedAt,
    orcaSessionId: agent.orcaSessionId,
    orcaKind: agent.kind,
    orcaWorktreeId: agent.worktreeId,
    orcaPaneKey: agent.paneKey
  };
  switch (agent.state) {
    case "working":
      return { ...base, kind: "working", detail: "作業中" };
    case "waiting":
      return { ...base, kind: "attention", detail: "入力待ち", attentionReason: "input" };
    case "blocked":
      return { ...base, kind: "attention", detail: "許可待ち", attentionReason: "permission" };
    case "done":
      return { ...base, kind: "attention", detail: "返信を確認してください", attentionReason: "completion" };
  }
}

export async function findOrcaCli(
  candidates = ORCA_CLI_CANDIDATES,
  isExecutable: (filePath: string) => Promise<boolean> = async (filePath) => {
    try {
      await access(filePath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** Orca CLIを絶対パスで呼び、JSONを返す。CLIが無ければ例外。 */
export function createOrcaCommandRunner(timeoutMs = 4_000): OrcaCommandRunner {
  let cliPath: Promise<string | undefined> | undefined;
  return async (args) => {
    cliPath ??= findOrcaCli();
    const executable = await cliPath;
    if (!executable) {
      cliPath = undefined;
      throw new Error("Orca CLI was not found");
    }
    // 出力には会話本文が含まれ得るため、エラーにはコマンド名と終了理由だけを残す。
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(executable, [...args, "--json"], {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: timeoutMs
      }));
    } catch (error: unknown) {
      const { code, killed } = error as { code?: unknown; killed?: unknown };
      throw new Error(`orca ${args.slice(0, 2).join(" ")} failed (${killed ? "timeout" : String(code ?? "error")})`);
    }
    try {
      return JSON.parse(stdout) as unknown;
    } catch {
      throw new Error(`orca ${args.slice(0, 2).join(" ")} returned invalid JSON`);
    }
  };
}

export interface OrcaAgentMonitorOptions {
  intervalMs?: number;
  failureThreshold?: number;
  runCommand?: OrcaCommandRunner;
  /**
   * 定期ポーリングの最短間隔。プッシュ(Stream Deck Bridge)が使える間は長くして、
   * CLIの起動回数を減らす。`pollSoon` には効かない。
   */
  scheduledIntervalMs?: (now: number) => number;
}

/**
 * Orcaのエージェント一覧を定期的に読む。
 * 連続して読めなかった場合だけ `undefined` を通知し、従来の経路に戻す。
 */
export class OrcaAgentMonitor {
  readonly #intervalMs: number;
  readonly #failureThreshold: number;
  readonly #runCommand: OrcaCommandRunner;
  readonly #scheduledIntervalMs: (now: number) => number;
  #lastPollAt = Number.NEGATIVE_INFINITY;
  #failures = 0;
  #available = false;
  #timer?: NodeJS.Timeout;
  #soonTimer?: NodeJS.Timeout;
  #polling = false;

  constructor(
    private readonly onAgents: (agents: OrcaAgent[] | undefined) => void,
    private readonly onError: (error: unknown) => void,
    options: OrcaAgentMonitorOptions = {}
  ) {
    this.#intervalMs = options.intervalMs ?? 5_000;
    this.#failureThreshold = options.failureThreshold ?? 3;
    this.#runCommand = options.runCommand ?? createOrcaCommandRunner();
    this.#scheduledIntervalMs = options.scheduledIntervalMs ?? (() => 0);
  }

  start(): void {
    void this.poll();
    this.#timer = setInterval(() => void this.pollScheduled(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    if (this.#soonTimer) clearTimeout(this.#soonTimer);
    this.#timer = undefined;
    this.#soonTimer = undefined;
  }

  /** フック受信などで状態が変わりそうなときに、短い遅延のあと1回だけ読み直す。 */
  pollSoon(delayMs = 300): void {
    if (this.#soonTimer) return;
    this.#soonTimer = setTimeout(() => {
      this.#soonTimer = undefined;
      void this.poll();
    }, delayMs);
    this.#soonTimer.unref();
  }

  /** タイマーからの呼び出し。最短間隔に満たなければ読まない。 */
  async pollScheduled(now = Date.now()): Promise<void> {
    if (now - this.#lastPollAt < this.#scheduledIntervalMs(now)) return;
    await this.poll(now);
  }

  async poll(now = Date.now()): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    this.#lastPollAt = now;
    try {
      const agents = parseOrcaAgents(await this.#runCommand(["agent", "list"]), now);
      this.#failures = 0;
      this.#available = true;
      this.onAgents(agents);
    } catch (error: unknown) {
      this.#failures++;
      if (this.#failures === this.#failureThreshold) {
        if (this.#available) this.onError(error);
        this.#available = false;
        this.onAgents(undefined);
      }
    } finally {
      this.#polling = false;
    }
  }
}

function terminalHandleForPane(response: unknown, paneKey: string): string | undefined {
  const terminals = orcaResult(response).terminals;
  if (!Array.isArray(terminals)) return undefined;
  for (const item of terminals) {
    const terminal = asRecord(item);
    if (!terminal) continue;
    const key = `${String(terminal.tabId)}:${String(terminal.leafId)}`;
    if (key === paneKey && typeof terminal.handle === "string" && SELECTOR_PATTERN.test(terminal.handle)) {
      return terminal.handle;
    }
  }
  return undefined;
}

function windowForWorkspace(response: unknown, worktreeId: string): string {
  const result = orcaResult(response);
  const owner = asRecord(result.ownerByWorkspace)?.[worktreeId];
  const ownerKey = typeof owner === "string" ? owner : asRecord(owner)?.windowKey;
  if (typeof ownerKey === "string" && SELECTOR_PATTERN.test(ownerKey)) return ownerKey;
  if (Array.isArray(result.windows)) {
    for (const item of result.windows) {
      const window = asRecord(item);
      const active = asRecord(asRecord(window?.view)?.activeWorkspace)?.workspaceKey;
      if (active === worktreeId && typeof window?.windowKey === "string" && SELECTOR_PATTERN.test(window.windowKey)) {
        return window.windowKey;
      }
    }
  }
  return "main";
}

/**
 * Orca上のタスクを前面に出す。
 * ターミナル型は該当タブまで、チャット型はワークスペースのウィンドウまで。
 * 最後に必ずOrcaアプリ自体を前面にする。
 */
export async function focusOrcaSession(
  session: Pick<SessionStatus, "orcaKind" | "orcaPaneKey" | "orcaWorktreeId">,
  runCommand: OrcaCommandRunner,
  openApp: () => Promise<void>,
  onError?: (error: unknown) => void
): Promise<void> {
  const worktreeId = session.orcaWorktreeId;
  const attempt = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error: unknown) {
      onError?.(error);
    }
  };

  if (worktreeId && !worktreeId.startsWith("folder:")) {
    await attempt(async () => {
      await runCommand(["worktree", "activate", "--worktree", `id:${worktreeId}`]);
    });
  }
  if (session.orcaKind === "terminal" && session.orcaPaneKey) {
    const paneKey = session.orcaPaneKey;
    await attempt(async () => {
      const handle = terminalHandleForPane(await runCommand(["terminal", "list"]), paneKey);
      if (handle) await runCommand(["terminal", "switch", "--terminal", handle]);
    });
  }
  await attempt(async () => {
    const windowKey = worktreeId ? windowForWorkspace(await runCommand(["window", "list"]), worktreeId) : "main";
    await runCommand(["window", "focus", windowKey]);
  });
  await openApp();
}
