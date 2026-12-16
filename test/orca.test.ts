import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";

import { ClaudeOrcaOriginResolver, orcaOriginFromProcessEnvironment } from "../src/claude-orca-origin";
import {
  findOrcaCli,
  focusOrcaSession,
  OrcaAgentMonitor,
  orcaSessionFromAgent,
  parseOrcaAgents,
  type OrcaAgent
} from "../src/orca";
import { HookServer } from "../src/server";
import { SessionAppActivator, type SessionLaunchTarget } from "../src/session-app";
import { StatusStore, type SessionStatus } from "../src/status";

const NOW = 10 * 60 * 60 * 1_000;

function agentEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orcaSessionId: "3a3aa111-dd70-4528-b3a4-812c95583871",
    kind: "chat",
    agent: "claude",
    state: "working",
    worktreeId: "folder:c6ffc600",
    workspace: "workspace-a",
    hostId: "local",
    paneKey: "structured-agent-session-3a3aa111-dd70-4528-b3a4-812c95583871:leaf",
    title: "Fix login",
    lastAssistantMessage: "secret conversation body",
    updatedAt: NOW - 1_000,
    ...overrides
  };
}

function listResponse(...agents: Record<string, unknown>[]): unknown {
  return { id: "x", ok: true, result: { agents, truncated: false } };
}

function orcaAgent(overrides: Partial<OrcaAgent> = {}): OrcaAgent {
  return parseOrcaAgents(listResponse(agentEntry()), NOW).map((agent) => ({ ...agent, ...overrides }))[0]!;
}

test("keeps only recent local Claude and Codex agents from the Orca list", () => {
  const agents = parseOrcaAgents(
    listResponse(
      agentEntry(),
      agentEntry({ orcaSessionId: "codex-1", agent: "codex", kind: "terminal", state: "done" }),
      agentEntry({ orcaSessionId: "other-agent", agent: "opencode2" }),
      agentEntry({ orcaSessionId: "remote", hostId: "ssh-box" }),
      agentEntry({ orcaSessionId: "old", updatedAt: NOW - 9 * 60 * 60 * 1_000 }),
      agentEntry({ orcaSessionId: "unknown-state", state: "sleeping" })
    ),
    NOW
  );
  assert.deepEqual(agents.map((agent) => agent.orcaSessionId), ["3a3aa111-dd70-4528-b3a4-812c95583871", "codex-1"]);
});

test("never keeps the Orca conversation body", () => {
  const [agent] = parseOrcaAgents(listResponse(agentEntry()), NOW);
  assert.ok(agent);
  assert.equal(JSON.stringify(agent).includes("secret conversation body"), false);
  assert.equal(JSON.stringify(orcaSessionFromAgent(agent)).includes("secret conversation body"), false);
});

test("rejects an Orca CLI error response", () => {
  assert.throws(() => parseOrcaAgents({ ok: false, error: { code: "runtime_unavailable" } }, NOW));
});

test("maps Orca agent states to display states", () => {
  assert.deepEqual(
    (["working", "waiting", "blocked", "done"] as const).map((state) => {
      const session = orcaSessionFromAgent(orcaAgent({ state }));
      return [session.kind, session.attentionReason, session.detail];
    }),
    [
      ["working", undefined, "作業中"],
      ["attention", "input", "入力待ち"],
      ["attention", "permission", "許可待ち"],
      ["attention", "completion", "返信を確認してください"]
    ]
  );
});

function hookSession(store: StatusStore, sessionId: string, orcaSessionId?: string, now = NOW - 2_000): void {
  store.applyHook(
    { hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: "/tmp/workspace-a", prompt: "Hook task" },
    now,
    "claude",
    orcaSessionId ? { orcaSessionId } : {}
  );
}

test("shows an Orca task once, replacing the matching Claude hook session", () => {
  const store = new StatusStore();
  hookSession(store, "claude-in-orca", "3a3aa111-dd70-4528-b3a4-812c95583871");
  hookSession(store, "claude-elsewhere");
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent())]);

  const visible = [0, 1, 2].map((slot) => store.sessionSnapshot(slot, NOW).sessionId);
  assert.deepEqual(visible, [
    "orca:3a3aa111-dd70-4528-b3a4-812c95583871",
    "claude:claude-elsewhere",
    "empty:2"
  ]);
});

test("uses the hook task name when the Orca title is only the workspace name", () => {
  const store = new StatusStore();
  hookSession(store, "claude-in-orca", "3a3aa111-dd70-4528-b3a4-812c95583871");
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent({ title: "workspace-a" }))]);
  assert.equal(store.sessionSnapshot(0, NOW).task, "Hook task");

  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent({ title: "Named chat" }))]);
  assert.equal(store.sessionSnapshot(0, NOW).task, "Named chat");
});

test("hides Codex sessions started from Orca while the Orca list is available", () => {
  const store = new StatusStore();
  const codexFromOrca: SessionStatus = {
    sessionId: "codex:thread-1",
    agent: "codex",
    originator: "orca_desktop",
    kind: "working",
    project: "p",
    task: "t",
    detail: "応答を作成中",
    startedAt: NOW - 3_000,
    updatedAt: NOW - 3_000
  };
  store.syncAgentSessions("codex", [codexFromOrca]);
  store.syncOrcaSessions([]);
  assert.equal(store.sessionSnapshot(0, NOW).sessionId, "empty:0");

  store.syncOrcaSessions(undefined);
  assert.equal(store.sessionSnapshot(0, NOW).sessionId, "codex:thread-1");
});

test("falls back to hook sessions when Orca becomes unavailable", () => {
  const store = new StatusStore();
  hookSession(store, "claude-in-orca", "3a3aa111-dd70-4528-b3a4-812c95583871");
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent())]);
  assert.equal(store.sessionSnapshot(0, NOW).sessionId, "orca:3a3aa111-dd70-4528-b3a4-812c95583871");

  assert.equal(store.syncOrcaSessions(undefined), true);
  assert.equal(store.sessionSnapshot(0, NOW).sessionId, "claude:claude-in-orca");
});

test("Codex sync does not remove Orca Codex tasks", () => {
  const store = new StatusStore();
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent({ agent: "codex" }))]);
  store.syncAgentSessions("codex", []);
  assert.equal(store.sessionSnapshot(0, NOW).sessionId, "orca:3a3aa111-dd70-4528-b3a4-812c95583871");
});

test("keeps an acknowledged Orca completion hidden until Orca reports a newer update", () => {
  const store = new StatusStore();
  const done = orcaSessionFromAgent(orcaAgent({ state: "done" }));
  store.syncOrcaSessions([done]);
  assert.equal(store.acknowledgeSession(done.sessionId), true);
  store.syncOrcaSessions([done]);
  assert.equal(store.sessionSnapshot(0, NOW).sessionId, "empty:0");

  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent({ state: "done", updatedAt: NOW - 10 }))]);
  assert.equal(store.sessionSnapshot(0, NOW).kind, "attention");
});

test("restores persisted Orca sessions without showing them before Orca answers", () => {
  const store = new StatusStore();
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent())]);
  const restored = new StatusStore();
  restored.restore(store.export(), NOW);
  assert.equal(restored.export().length, 1);
  assert.equal(restored.sessionSnapshot(0, NOW).sessionId, "empty:0");
  restored.syncOrcaSessions([orcaSessionFromAgent(orcaAgent())]);
  assert.equal(restored.sessionSnapshot(0, NOW).sessionId, "orca:3a3aa111-dd70-4528-b3a4-812c95583871");
});

test("reports Orca as unavailable only after repeated failures", async () => {
  const calls: Array<OrcaAgent[] | undefined> = [];
  let fail = false;
  const monitor = new OrcaAgentMonitor((agents) => calls.push(agents), () => undefined, {
    failureThreshold: 2,
    runCommand: async () => {
      if (fail) throw new Error("not running");
      return listResponse(agentEntry());
    }
  });
  await monitor.poll(NOW);
  fail = true;
  await monitor.poll(NOW);
  assert.equal(calls.length, 1);
  await monitor.poll(NOW);
  await monitor.poll(NOW);
  assert.deepEqual(calls.map((value) => value?.length), [1, undefined]);
});

test("finds the Orca CLI at its first executable location", async () => {
  assert.equal(
    await findOrcaCli(["/missing/orca", "/present/orca"], async (filePath) => filePath === "/present/orca"),
    "/present/orca"
  );
  assert.equal(await findOrcaCli(["/missing/orca"], async () => false), undefined);
});

test("switches to the Orca terminal tab of a terminal agent", async () => {
  const commands: string[][] = [];
  let opened = 0;
  await focusOrcaSession(
    {
      orcaKind: "terminal",
      orcaPaneKey: "tab-1:leaf-1",
      orcaWorktreeId: "repo-1::/Users/me/project"
    },
    async (args) => {
      commands.push(args);
      if (args[0] === "terminal" && args[1] === "list") {
        return {
          ok: true,
          result: {
            terminals: [
              { handle: "term_other", tabId: "tab-2", leafId: "leaf-1" },
              { handle: "term_target", tabId: "tab-1", leafId: "leaf-1" }
            ]
          }
        };
      }
      if (args[0] === "window" && args[1] === "list") {
        return { ok: true, result: { windows: [{ windowKey: "main" }], ownerByWorkspace: {} } };
      }
      return { ok: true, result: {} };
    },
    async () => {
      opened++;
    }
  );
  assert.deepEqual(commands, [
    ["worktree", "activate", "--worktree", "id:repo-1::/Users/me/project"],
    ["terminal", "list"],
    ["terminal", "switch", "--terminal", "term_target"],
    ["window", "list"],
    ["window", "focus", "main"]
  ]);
  assert.equal(opened, 1);
});

test("focuses the window that owns a chat's folder workspace", async () => {
  const commands: string[][] = [];
  await focusOrcaSession(
    { orcaKind: "chat", orcaWorktreeId: "folder:abc" },
    async (args) => {
      commands.push(args);
      if (args[0] === "window" && args[1] === "list") {
        return {
          ok: true,
          result: {
            windows: [
              { windowKey: "main", view: { activeWorkspace: { workspaceKey: "folder:other" } } },
              { windowKey: "win-2", view: { activeWorkspace: { workspaceKey: "folder:abc" } } }
            ],
            ownerByWorkspace: {}
          }
        };
      }
      return { ok: true, result: {} };
    },
    async () => undefined
  );
  assert.deepEqual(commands, [["window", "list"], ["window", "focus", "win-2"]]);
});

test("still brings Orca forward when the Orca CLI fails", async () => {
  let opened = 0;
  const errors: unknown[] = [];
  await focusOrcaSession(
    { orcaKind: "chat", orcaWorktreeId: "folder:abc" },
    async () => {
      throw new Error("runtime unavailable");
    },
    async () => {
      opened++;
    },
    (error) => errors.push(error)
  );
  assert.equal(opened, 1);
  assert.equal(errors.length, 1);
});

test("activates Orca for Orca tasks instead of the agent's own app", async () => {
  const opened: SessionLaunchTarget[] = [];
  const activator = new SessionAppActivator({
    readClaudeSessionRecords: async () => [],
    openTarget: async (target) => {
      opened.push(target);
    }
  });
  assert.equal(await activator.activate(orcaSessionFromAgent(orcaAgent())), true);
  assert.deepEqual(opened, [{ kind: "bundle", value: "com.stablyai.orca" }]);
});

test("reads Orca identifiers sent by the hook command", async () => {
  const store = new StatusStore();
  const server = new HookServer(store, 0, () => undefined);
  const port = await server.start();
  try {
    await new Promise<void>((resolve, reject) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/hook/claude",
          headers: {
            "Content-Type": "application/json",
            "X-Orca-Session-Id": "3a3aa111-dd70-4528-b3a4-812c95583871",
            "X-Orca-Pane-Key": "bad value; rm -rf /"
          }
        },
        (response) => {
          response.resume();
          response.on("end", resolve);
        }
      );
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "x" }));
    });
  } finally {
    await server.stop();
  }
  const [session] = store.export();
  assert.equal(session?.orcaSessionId, "3a3aa111-dd70-4528-b3a4-812c95583871");
  assert.equal(session?.orcaPaneKey, undefined);
});

test("reads only Orca identifiers from a Claude process environment", () => {
  const output =
    "/usr/local/bin/claude --resume x CLAUDE_CODE_ENTRYPOINT=orca ORCA_AGENT_SESSION_TOKEN=secret " +
    "ORCA_AGENT_SESSION_ID=3a3aa111-dd70-4528-b3a4-812c95583871 ORCA_AGENT_PANE=tab-1:leaf-1 HOME=/Users/me\n";
  assert.deepEqual(orcaOriginFromProcessEnvironment(output), {
    orcaSessionId: "3a3aa111-dd70-4528-b3a4-812c95583871",
    orcaPaneKey: "tab-1:leaf-1"
  });
  assert.equal(orcaOriginFromProcessEnvironment("/usr/local/bin/claude CLAUDE_CODE_ENTRYPOINT=claude-desktop"), undefined);
});

test("merges a Claude session that started before the hook update into its Orca task", async () => {
  const store = new StatusStore();
  hookSession(store, "old-hook-session");
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent())]);
  assert.equal(store.sessionSnapshot(1, NOW).sessionId, "claude:old-hook-session");

  let psCalls = 0;
  const resolver = new ClaudeOrcaOriginResolver({
    readSessionRecords: async () => [{ pid: 42, sessionId: "old-hook-session" }],
    readProcessEnvironment: async (pid) => {
      psCalls++;
      return pid === 42 ? "claude ORCA_AGENT_SESSION_ID=3a3aa111-dd70-4528-b3a4-812c95583871" : undefined;
    }
  });
  const origin = await resolver.resolve("old-hook-session", NOW);
  assert.ok(origin);
  assert.equal(store.setSessionOrigin("claude:old-hook-session", origin), true);
  assert.equal(store.setSessionOrigin("claude:old-hook-session", origin), false);
  store.syncOrcaSessions([orcaSessionFromAgent(orcaAgent())]);
  assert.deepEqual([0, 1].map((slot) => store.sessionSnapshot(slot, NOW).sessionId), [
    "orca:3a3aa111-dd70-4528-b3a4-812c95583871",
    "empty:1"
  ]);
  await resolver.resolve("old-hook-session", NOW);
  assert.equal(psCalls, 1);
});

test("does not re-read a non-Orca Claude process on every hook", async () => {
  let psCalls = 0;
  const resolver = new ClaudeOrcaOriginResolver({
    readSessionRecords: async () => [{ pid: 7, sessionId: "desktop" }],
    readProcessEnvironment: async () => {
      psCalls++;
      return "claude CLAUDE_CODE_ENTRYPOINT=claude-desktop";
    },
    missTtlMs: 60_000
  });
  assert.equal(await resolver.resolve("desktop", NOW), undefined);
  assert.equal(await resolver.resolve("desktop", NOW + 1_000), undefined);
  assert.equal(psCalls, 1);
  await resolver.resolve("desktop", NOW + 61_000);
  assert.equal(psCalls, 2);
});
