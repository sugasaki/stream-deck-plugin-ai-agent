import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { readClaudeSessionRecords, type ClaudeSessionRecord } from "./session-app";
import type { HookOrigin } from "./status";

const execFileAsync = promisify(execFile);
const MISS_TTL_MS = 60_000;

const SESSION_ID_PATTERN = /(?:^|\s)ORCA_AGENT_SESSION_ID=([A-Za-z0-9_-]{1,120})(?=\s|$)/;
const PANE_KEY_PATTERN = /(?:^|\s)ORCA_PANE_KEY=([A-Za-z0-9:_-]{1,240})(?=\s|$)/;
const AGENT_PANE_PATTERN = /(?:^|\s)ORCA_AGENT_PANE=([A-Za-z0-9:_-]{1,240})(?=\s|$)/;

/**
 * `ps eww` の出力からOrcaの識別子だけを取り出す。
 * 他の環境変数(トークン等)は返り値にも例外にも含めない。
 */
export function orcaOriginFromProcessEnvironment(output: string): HookOrigin | undefined {
  const origin: HookOrigin = {};
  const sessionId = output.match(SESSION_ID_PATTERN)?.[1];
  const paneKey = output.match(PANE_KEY_PATTERN)?.[1] ?? output.match(AGENT_PANE_PATTERN)?.[1];
  if (sessionId) origin.orcaSessionId = sessionId;
  if (paneKey) origin.orcaPaneKey = paneKey;
  return sessionId || paneKey ? origin : undefined;
}

async function defaultReadProcessEnvironment(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["eww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 2_000
    });
    return stdout;
  } catch {
    return undefined;
  }
}

export interface ClaudeOrcaOriginResolverOptions {
  readSessionRecords?: () => Promise<ClaudeSessionRecord[]>;
  readProcessEnvironment?: (pid: number) => Promise<string | undefined>;
  missTtlMs?: number;
}

/**
 * フックがOrcaの識別子を送らないClaudeセッション(フック更新前から動いているもの)について、
 * そのClaudeプロセスの環境変数からOrcaの識別子を補う。
 */
export class ClaudeOrcaOriginResolver {
  readonly #readSessionRecords: () => Promise<ClaudeSessionRecord[]>;
  readonly #readProcessEnvironment: (pid: number) => Promise<string | undefined>;
  readonly #missTtlMs: number;
  readonly #found = new Map<string, HookOrigin>();
  readonly #missedAt = new Map<string, number>();

  constructor(options: ClaudeOrcaOriginResolverOptions = {}) {
    const sessionsRoot = path.resolve(
      path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude"), "sessions")
    );
    this.#readSessionRecords = options.readSessionRecords ?? (() => readClaudeSessionRecords(sessionsRoot));
    this.#readProcessEnvironment = options.readProcessEnvironment ?? defaultReadProcessEnvironment;
    this.#missTtlMs = options.missTtlMs ?? MISS_TTL_MS;
  }

  async resolve(sessionId: string, now = Date.now()): Promise<HookOrigin | undefined> {
    const cached = this.#found.get(sessionId);
    if (cached) return cached;
    const missedAt = this.#missedAt.get(sessionId);
    if (missedAt !== undefined && now - missedAt < this.#missTtlMs) return undefined;

    const record = (await this.#readSessionRecords()).find((item) => item.sessionId === sessionId);
    const environment = record ? await this.#readProcessEnvironment(record.pid) : undefined;
    const origin = environment ? orcaOriginFromProcessEnvironment(environment) : undefined;
    if (origin) {
      this.#found.set(sessionId, origin);
      this.#missedAt.delete(sessionId);
    } else {
      this.#missedAt.set(sessionId, now);
    }
    return origin;
  }
}
