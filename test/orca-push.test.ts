import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";

import { createPoster, StreamDeckBridge, statusMessage, type BridgeMessage } from "../orca-plugin/src/bridge";
import { OrcaAgentMonitor, parseOrcaAgents, type OrcaAgent, type OrcaAgentState } from "../src/orca";
import {
  ORCA_PUSH_RECONCILE_MS,
  ORCA_PUSH_STALE_MS,
  OrcaPushOverlay,
  parseOrcaPushMessage,
  type OrcaPushMessage
} from "../src/orca-push";
import { HookServer } from "../src/server";
import { StatusStore } from "../src/status";

const NOW = 10 * 60 * 60 * 1_000;
const CHAT_PANE = "structured-agent-session-chat-1:leaf";
const TERMINAL_PANE = "tab-1:leaf-1";

function agents(): OrcaAgent[] {
  return parseOrcaAgents(
    {
      ok: true,
      result: {
        agents: [
          {
            orcaSessionId: "chat-1",
            kind: "chat",
            agent: "claude",
            state: "working",
            worktreeId: "folder:a",
            workspace: "workspace-a",
            hostId: "local",
            paneKey: CHAT_PANE,
            title: "Fix login",
            updatedAt: NOW - 10_000
          },
          {
            orcaSessionId: "term-1",
            kind: "terminal",
            agent: "codex",
            state: "working",
            worktreeId: "repo::/w",
            workspace: "workspace-b",
            hostId: "local",
            paneKey: TERMINAL_PANE,
            title: "Refactor",
            updatedAt: NOW - 20_000
          }
        ]
      }
    },
    NOW
  );
}

const status = (paneKey: string, state: OrcaAgentState, receivedAt: number): OrcaPushMessage => ({
  type: "status",
  paneKey,
  state,
  receivedAt
});

test("accepts only versioned hello and status messages and drops unknown fields", () => {
  assert.deepEqual(parseOrcaPushMessage({ v: 1, type: "hello" }), { type: "hello" });
  assert.deepEqual(
    parseOrcaPushMessage({
      v: 1,
      type: "status",
      paneKey: CHAT_PANE,
      state: "done",
      receivedAt: NOW,
      lastAssistantMessage: "secret conversation body",
      title: "secret title"
    }),
    { type: "status", paneKey: CHAT_PANE, state: "done", receivedAt: NOW }
  );
  assert.equal(parseOrcaPushMessage({ v: 2, type: "hello" }), undefined);
  assert.equal(parseOrcaPushMessage({ v: 1, type: "status", paneKey: "a\nb", state: "done", receivedAt: NOW }), undefined);
  assert.equal(parseOrcaPushMessage({ v: 1, type: "status", paneKey: CHAT_PANE, state: "sleeping", receivedAt: NOW }), undefined);
  assert.equal(parseOrcaPushMessage({ v: 1, type: "status", paneKey: CHAT_PANE, state: "done" }), undefined);
  assert.equal(parseOrcaPushMessage([]), undefined);
});

test("shows a pushed state change at once on top of the Orca CLI list", () => {
  const overlay = new OrcaPushOverlay();
  overlay.setBaseline(agents(), NOW - 9_000);
  assert.equal(overlay.apply({ type: "hello" }, NOW), "connected");
  assert.equal(overlay.apply(status(CHAT_PANE, "done", NOW), NOW), "changed");
  const [chat, terminal] = overlay.agents()!;
  assert.equal(chat?.state, "done");
  assert.equal(chat?.updatedAt, NOW);
  assert.equal(chat?.title, "Fix login");
  assert.equal(terminal?.state, "working");
});

test("does not reorder tasks when the pushed state is unchanged", () => {
  const overlay = new OrcaPushOverlay();
  overlay.setBaseline(agents(), NOW - 9_000);
  overlay.apply({ type: "hello" }, NOW);
  assert.equal(overlay.apply(status(TERMINAL_PANE, "working", NOW), NOW), "unchanged");
  assert.equal(overlay.agents()![1]?.updatedAt, NOW - 20_000);
});

test("ignores pushes older than what is shown", () => {
  const overlay = new OrcaPushOverlay();
  overlay.setBaseline(agents(), NOW - 9_000);
  overlay.apply({ type: "hello" }, NOW);
  assert.equal(overlay.apply(status(CHAT_PANE, "waiting", NOW), NOW), "changed");
  assert.equal(overlay.apply(status(CHAT_PANE, "working", NOW - 1), NOW), "unchanged");
  assert.equal(overlay.agents()![0]?.state, "waiting");
});

test("asks for a CLI read when a pushed task is not in the list yet", () => {
  const overlay = new OrcaPushOverlay();
  overlay.setBaseline(agents(), NOW - 9_000);
  overlay.apply({ type: "hello" }, NOW);
  assert.equal(overlay.apply(status("structured-agent-session-new:leaf", "working", NOW), NOW), "unknown");
  assert.equal(overlay.agents()!.length, 2);
});

test("asks only once a minute about a pane the CLI list leaves out", () => {
  const overlay = new OrcaPushOverlay();
  overlay.setBaseline(agents(), NOW - 9_000);
  overlay.apply({ type: "hello" }, NOW);
  const other = "tab-9:leaf-9";
  const results = Array.from({ length: 10 }, (_, index) =>
    overlay.apply(status(other, index % 2 ? "working" : "done", NOW + index * 1_000), NOW + index * 1_000)
  );
  assert.deepEqual(results.filter((result) => result === "unknown").length, 1);
  overlay.setBaseline(agents(), NOW + 20_000);
  assert.equal(overlay.apply(status(other, "done", NOW + 30_000), NOW + 30_000), "unchanged");
  assert.equal(overlay.apply(status(other, "working", NOW + ORCA_PUSH_RECONCILE_MS), NOW + ORCA_PUSH_RECONCILE_MS), "unknown");
});

test("lets a later CLI read replace pushed states", () => {
  const overlay = new OrcaPushOverlay();
  overlay.setBaseline(agents(), NOW - 9_000);
  overlay.apply({ type: "hello" }, NOW);
  overlay.apply(status(CHAT_PANE, "done", NOW), NOW);
  const later = agents().map((agent) => ({ ...agent, state: "waiting" as const }));
  overlay.setBaseline(later, NOW + 60_000);
  assert.equal(overlay.agents()![0]?.state, "waiting");
  overlay.setBaseline(undefined);
  assert.equal(overlay.agents(), undefined);
});

test("treats the bridge as gone when no hello arrives in time", () => {
  const overlay = new OrcaPushOverlay();
  assert.equal(overlay.isActive(NOW), false);
  assert.equal(overlay.apply({ type: "hello" }, NOW), "connected");
  assert.equal(overlay.apply({ type: "hello" }, NOW + 30_000), "alive");
  assert.equal(overlay.isActive(NOW + 30_000 + ORCA_PUSH_STALE_MS - 1), true);
  assert.equal(overlay.isActive(NOW + 30_000 + ORCA_PUSH_STALE_MS), false);
  assert.equal(overlay.apply({ type: "hello" }, NOW + 200_000), "connected");
});

test("polls the Orca CLI less often while pushes arrive, and still answers pollSoon", async () => {
  let reads = 0;
  let pushActive = false;
  const monitor = new OrcaAgentMonitor(() => undefined, () => undefined, {
    runCommand: async () => {
      reads++;
      return { ok: true, result: { agents: [] } };
    },
    scheduledIntervalMs: () => (pushActive ? ORCA_PUSH_RECONCILE_MS : 0)
  });
  await monitor.pollScheduled(NOW);
  await monitor.pollScheduled(NOW + 5_000);
  assert.equal(reads, 2);
  pushActive = true;
  await monitor.pollScheduled(NOW + 10_000);
  await monitor.pollScheduled(NOW + 60_000);
  assert.equal(reads, 2);
  await monitor.pollScheduled(NOW + 65_000);
  assert.equal(reads, 3);
  await monitor.poll(NOW + 66_000);
  assert.equal(reads, 4);
});

async function post(
  port: number,
  body: string,
  headers: Record<string, string>
): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, method: "POST", path: "/orca/push", headers }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

test("receives bridge pushes only as JSON without a browser origin", async () => {
  const received: OrcaPushMessage[] = [];
  const server = new HookServer(new StatusStore(), 0, () => undefined, undefined, (message) => received.push(message));
  const port = await server.start();
  try {
    const json = { "Content-Type": "application/json" };
    const hello = JSON.stringify({ v: 1, type: "hello" });
    assert.equal(await post(port, hello, json), 200);
    assert.equal(await post(port, hello, { ...json, Origin: "https://example.com" }), 403);
    assert.equal(await post(port, hello, { "Content-Type": "text/plain" }), 403);
    assert.equal(await post(port, "{", json), 400);
    assert.equal(await post(port, JSON.stringify({ v: 1, type: "status" }), json), 400);
    assert.deepEqual(received, [{ type: "hello" }]);
  } finally {
    await server.stop();
  }
});

test("the Orca bridge worker sends only the pane, state and time", () => {
  assert.deepEqual(
    statusMessage({
      paneKey: CHAT_PANE,
      state: "blocked",
      receivedAt: NOW,
      ...{ title: "secret title", sessionId: "provider", workspaceId: "folder:/Users/someone" }
    } as Parameters<typeof statusMessage>[0]),
    { v: 1, type: "status", paneKey: CHAT_PANE, state: "blocked", receivedAt: NOW }
  );
  assert.equal(statusMessage({ paneKey: CHAT_PANE, state: "sleeping", receivedAt: NOW }), undefined);
});

test("the Orca bridge worker posts in order and reports connection changes once", async () => {
  const sent: BridgeMessage[] = [];
  const connection: boolean[] = [];
  let reachable = true;
  const bridge = new StreamDeckBridge(async (message) => {
    sent.push(message);
    return reachable;
  }, (connected) => connection.push(connected));
  await bridge.heartbeat();
  await bridge.handleStatus({ paneKey: CHAT_PANE, state: "working", receivedAt: NOW });
  reachable = false;
  await bridge.handleStatus({ paneKey: CHAT_PANE, state: "done", receivedAt: NOW + 1 });
  await bridge.heartbeat();
  assert.deepEqual(sent.map((message) => message.type), ["hello", "status", "status", "hello"]);
  assert.deepEqual(connection, [true, false]);
});

test("the Orca bridge worker posts JSON to localhost and survives a refused connection", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const ok = createPoster(async (url, init) => {
    calls.push({ url: String(url), init: init! });
    return new Response("{}", { status: 200 });
  });
  assert.equal(await ok({ v: 1, type: "hello" }), true);
  assert.equal(calls[0]?.url, "http://127.0.0.1:37654/orca/push");
  assert.deepEqual(calls[0]?.init.headers, { "Content-Type": "application/json" });
  const refused = createPoster(async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.equal(await refused({ v: 1, type: "hello" }), false);
});

test("an Orca bridge push reaches the Stream Deck server end to end", async () => {
  const received: OrcaPushMessage[] = [];
  const server = new HookServer(new StatusStore(), 0, () => undefined, undefined, (message) => received.push(message));
  const port = await server.start();
  try {
    const bridge = new StreamDeckBridge(createPoster(fetch, `http://127.0.0.1:${port}/orca/push`));
    await bridge.heartbeat();
    await bridge.handleStatus({ paneKey: TERMINAL_PANE, state: "waiting", receivedAt: NOW });
    assert.equal(bridge.connected, true);
    assert.deepEqual(received, [
      { type: "hello" },
      { type: "status", paneKey: TERMINAL_PANE, state: "waiting", receivedAt: NOW }
    ]);
  } finally {
    await server.stop();
  }
});
