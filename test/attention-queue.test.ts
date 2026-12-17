import assert from "node:assert/strict";
import test from "node:test";

import { AttentionQueue } from "../src/attention-queue";
import {
  renderSkipKey,
  renderTileQuadrant,
  renderUpNextKey,
  renderWorkingKey,
  seamText,
  tileContent,
  waitingFor,
  wrapLines
} from "../src/queue-render";
import type { AttentionReason, SessionStatus } from "../src/status";

const NOW = 10 * 60 * 60 * 1_000;

function session(id: string, overrides: Partial<SessionStatus> = {}): SessionStatus {
  return {
    sessionId: id,
    agent: "claude",
    kind: "attention",
    attentionReason: "completion",
    project: "p",
    task: `task ${id}`,
    detail: "",
    startedAt: NOW - 60 * 60_000,
    updatedAt: NOW - 60_000,
    ...overrides
  };
}

const waiting = (id: string, reason: AttentionReason, minutesAgo: number): SessionStatus =>
  session(id, { attentionReason: reason, updatedAt: NOW - minutesAgo * 60_000 });

const ids = (sessions: readonly SessionStatus[]) => sessions.map((item) => item.sessionId);

test("puts stopped agents first, longest waiting first, then the newest completions", () => {
  const queue = new AttentionQueue();
  const { queue: ordered } = queue.view([
    waiting("done-old", "completion", 30),
    waiting("input-new", "input", 2),
    waiting("done-new", "completion", 1),
    waiting("permission", "permission", 1),
    waiting("input-old", "input", 20),
    session("working", { kind: "working" })
  ]);
  assert.deepEqual(ids(ordered), ["permission", "input-old", "input-new", "done-new", "done-old"]);
});

test("does not reorder the queue when working tasks update", () => {
  const queue = new AttentionQueue();
  const attention = [waiting("a", "completion", 3), waiting("b", "completion", 5)];
  const before = queue.view([...attention, session("w", { kind: "working", updatedAt: NOW - 10_000 })]);
  const after = queue.view([session("w", { kind: "working", updatedAt: NOW }), ...attention]);
  assert.deepEqual(ids(before.queue), ids(after.queue));
  assert.deepEqual(ids(after.working), ["w"]);
});

test("skipping moves the head to the back and cycles through the queue", () => {
  const queue = new AttentionQueue();
  const sessions = [waiting("a", "input", 10), waiting("b", "input", 5), waiting("c", "completion", 1)];
  assert.equal(queue.skip(sessions, NOW), true);
  assert.deepEqual(ids(queue.view(sessions).queue), ["b", "c", "a"]);
  queue.skip(sessions, NOW);
  assert.deepEqual(ids(queue.view(sessions).queue), ["c", "a", "b"]);
  queue.skip(sessions, NOW);
  assert.deepEqual(ids(queue.view(sessions).queue), ["a", "b", "c"]);
});

test("a skipped task comes back to its place when it changes again", () => {
  const queue = new AttentionQueue();
  const sessions = [waiting("a", "input", 10), waiting("b", "input", 5)];
  queue.skip(sessions, NOW);
  assert.deepEqual(ids(queue.view(sessions).queue), ["b", "a"]);
  const updated = [waiting("a", "permission", 0), waiting("b", "input", 5)];
  assert.deepEqual(ids(queue.view(updated).queue), ["a", "b"]);
});

test("does nothing when there is nothing to skip to", () => {
  const queue = new AttentionQueue();
  assert.equal(queue.skip([waiting("a", "input", 1)], NOW), false);
  assert.equal(queue.skip([], NOW), false);
});

test("wraps long task names by display width and marks the cut", () => {
  assert.deepEqual(wrapLines("短い", 9.6, 3), ["短い"]);
  const lines = wrapLines("あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほ", 9.6, 3);
  assert.equal(lines.length, 3);
  assert.ok(lines[2]!.endsWith("…"));
});

test("shows how long a task has been waiting", () => {
  assert.equal(waitingFor(20_000), "たった今");
  assert.equal(waitingFor(12 * 60_000), "12分");
  assert.equal(waitingFor(125 * 60_000), "2時間5分");
  assert.equal(waitingFor(26 * 60 * 60_000), "1日");
});

const decode = (uri: string) => decodeURIComponent(uri.replace("data:image/svg+xml,", ""));
/** SVGの文字だけを、描かれた順につなげる。境目で左右に分けた行も1つにつながる。 */
const textOf = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]).join("").replace(/\s+/g, "");

test("draws the head as one 288px tile split across four keys", () => {
  const content = tileContent(waiting("a", "permission", 12), { position: 1, total: 4, working: 2 }, NOW);
  const text = textOf(content);
  assert.match(text, /許可待ち/);
  assert.match(text, /taska/);
  assert.match(text, /1\/4件/);
  assert.match(text, /待ち12分/);
  assert.match(decode(renderTileQuadrant(content, "top-left")), /viewBox="0 0 144 144"/);
  assert.match(decode(renderTileQuadrant(content, "bottom-right")), /viewBox="144 144 144 144"/);
});

test("draws an empty queue with the working count", () => {
  const content = tileContent(undefined, { position: 0, total: 0, working: 3 }, NOW);
  const text = textOf(content);
  assert.match(text, /確認待ちなし/);
  assert.match(text, /作業中3件/);
});

test("splits a line at the key seam so no character straddles the gap", () => {
  const svg = seamText("許可待ち", 100, 42, "#fff");
  assert.match(svg, /x="137"[^>]*text-anchor="end"[^>]*>許可</);
  assert.match(svg, /x="151"[^>]*text-anchor="start"[^>]*>待ち</);
  assert.match(seamText("a<b", 10, 10, "#fff"), /&lt;/);
});

test("draws the skip, up-next and working keys", () => {
  assert.match(decode(renderSkipKey(5)), /次へ/);
  assert.match(decode(renderSkipKey(1)), /次なし/);
  assert.match(decode(renderUpNextKey(waiting("b", "input", 3), NOW)), /入力待ち/);
  assert.match(decode(renderUpNextKey(undefined, NOW)), /なし/);
  const working = decode(renderWorkingKey([session("w", { kind: "working", task: "build <x>" })], NOW));
  assert.match(working, /作業中 1/);
  assert.match(working, /build &lt;x&gt;/);
});
