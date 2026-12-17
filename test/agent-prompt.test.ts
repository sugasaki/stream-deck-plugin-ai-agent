import assert from "node:assert/strict";
import test from "node:test";

import {
  excerptMessage,
  plainText,
  PromptMemory,
  promptFromHook,
  promptFromOrcaRead
} from "../src/agent-prompt";
import { QueueContext } from "../src/queue-action";
import { promptPages, tileContent, wrapSeamLines } from "../src/queue-render";
import { characterWidth } from "../src/render";
import type { SessionAppActivator } from "../src/session-app";
import { type SessionStatus, StatusStore } from "../src/status";

const NOW = 10 * 60 * 60 * 1_000;

function session(overrides: Partial<SessionStatus> = {}): SessionStatus {
  return {
    sessionId: "claude:a",
    agent: "claude",
    kind: "attention",
    attentionReason: "permission",
    project: "p",
    task: "タスク",
    detail: "",
    startedAt: NOW - 60_000,
    updatedAt: NOW - 60_000,
    ...overrides
  };
}

function textOf(svg: string): string {
  return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]).join("").replace(/\s+/g, "");
}

test("許可を求めるフックから、ツール名と実行しようとしている内容を取り出す", () => {
  assert.deepEqual(
    promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm run build" } }),
    { kind: "permission", heading: "Bash", text: "npm run build" }
  );
  assert.deepEqual(
    promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Edit", tool_input: { file_path: "/Users/me/repo/src/app.ts" } }),
    { kind: "permission", heading: "Edit", text: "…/src/app.ts" }
  );
  assert.equal(
    promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "mcp__github__create_issue", tool_input: { title: "x" } })?.heading,
    "create issue"
  );
});

test("質問ツールからは質問文と選択肢を取り出す", () => {
  const prompt = promptFromHook({
    hook_event_name: "PreToolUse",
    tool_name: "AskUserQuestion",
    tool_input: {
      questions: [
        { question: "どちらにしますか？", options: [{ label: "A案" }, { label: "B案" }] },
        { question: "もう1問", options: [] }
      ]
    }
  });
  assert.deepEqual(prompt, { kind: "question", text: "どちらにしますか？\n(ほか1問)", options: ["A案", "B案"] });
});

test("返信は、質問で終わる段落から後ろを、Markdownの記号を外して取り出す", () => {
  const message = "## 結果\n\n**ビルド**は成功しました。\n\n- `README.md` を更新\n- 用語を統一\n\n日本語版も揃えますか？\n\n以上です。";
  assert.equal(excerptMessage(message), "日本語版も揃えますか？\n以上です。");
  assert.equal(excerptMessage("前置きの段落です。前置きの段落です。前置きの段落です。前置きの段落です。前置き。\n\n終わりました。"),
    "前置きの段落です。前置きの段落です。前置きの段落です。前置きの段落です。前置き。\n終わりました。");
  assert.equal(plainText("[リンク](https://example.com) と `code`"), "リンク と code");
  assert.deepEqual(promptFromHook({ hook_event_name: "Stop", last_assistant_message: "完了しました。" }), {
    kind: "message",
    text: "完了しました。"
  });
});

test("ユーザーが応答したり作業が進んだりしたら内容を消す", () => {
  assert.equal(promptFromHook({ hook_event_name: "UserPromptSubmit", prompt: "ok" }), null);
  assert.equal(promptFromHook({ hook_event_name: "PreToolUse", tool_name: "Bash" }), null);
  assert.equal(promptFromHook({ hook_event_name: "PostToolUse", tool_name: "Bash" }), null);
  assert.equal(promptFromHook({ hook_event_name: "Notification", message: "x" }), undefined);
});

test("PromptMemory: 通知文は詳しい内容が無いときだけ使い、サブエージェントでは変えない", () => {
  const memory = new PromptMemory();
  const head = session();
  memory.applyHook(head.sessionId, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } });
  memory.applyHook(head.sessionId, { hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission" });
  assert.equal(memory.get(head)?.text, "ls");
  memory.applyHook(head.sessionId, { hook_event_name: "PreToolUse", tool_name: "Read", agent_id: "sub" });
  assert.equal(memory.get(head)?.text, "ls");
  assert.equal(memory.get({ ...head, kind: "working" }), undefined);
  memory.applyHook(head.sessionId, { hook_event_name: "PostToolUse", tool_name: "Bash" });
  assert.equal(memory.get(head), undefined);
  memory.applyHook(head.sessionId, { hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission" });
  assert.deepEqual(memory.get(head), { kind: "permission", text: "Claude needs your permission" });
});

test("PromptMemory: Orca上のフック由来の内容は、OrcaのセッションIDからも引ける", () => {
  const memory = new PromptMemory();
  memory.applyHook("claude:a", { hook_event_name: "Stop", last_assistant_message: "どうしますか？" }, "o1");
  const orcaSession = session({ sessionId: "orca:o1", orcaSessionId: "o1", attentionReason: "completion" });
  assert.equal(memory.get(orcaSession)?.text, "どうしますか？");
  assert.equal(memory.needsOrcaRead(orcaSession), false);
  memory.retain([orcaSession]);
  assert.equal(memory.get(orcaSession), undefined);
});

test("PromptMemory: Orcaから読んだ内容はタスクの更新時刻ごとに1回だけ読む", () => {
  const memory = new PromptMemory();
  const head = session({ sessionId: "orca:o2", orcaSessionId: "o2" });
  assert.equal(memory.needsOrcaRead(head), true);
  memory.setOrca(head, { kind: "permission", heading: "Bash", text: "" });
  assert.equal(memory.needsOrcaRead(head), false);
  assert.equal(memory.get(head)?.heading, "Bash");
  const updated = { ...head, updatedAt: head.updatedAt + 1 };
  assert.equal(memory.get(updated), undefined);
  assert.equal(memory.needsOrcaRead(updated), true);
});

test("Orcaの会話から、最後の返信と許可待ちのツール名を取り出す", () => {
  const response = {
    result: {
      entries: [
        { kind: "message", role: "assistant", text: "古い返信" },
        { kind: "tool", name: "Bash", state: "pending" },
        { kind: "message", role: "assistant", text: "テストを流してよいですか？" }
      ]
    }
  };
  assert.deepEqual(promptFromOrcaRead(response, "completion"), { kind: "message", text: "テストを流してよいですか？" });
  assert.deepEqual(promptFromOrcaRead(response, "permission"), {
    kind: "permission",
    heading: "Bash",
    text: "テストを流してよいですか？"
  });
  assert.equal(promptFromOrcaRead({ result: { entries: [] } }, "input"), undefined);
});

test("QueueContext: Orcaのタスクは1回だけ読み、読み終わったら内容を返す", async () => {
  const store = new StatusStore();
  let reads = 0;
  const context = new QueueContext(store, {} as SessionAppActivator, () => undefined, undefined, async () => {
    reads++;
    return { kind: "message", text: "読んだ内容" };
  });
  const head = session({ sessionId: "orca:o3", orcaSessionId: "o3", attentionReason: "completion" });
  assert.equal(context.promptFor(head), undefined);
  assert.equal(context.promptFor(head), undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.promptFor(head)?.text, "読んだ内容");
  assert.equal(reads, 1);
});

test("会話本文とツール入力は状態ファイルに入らない", () => {
  const store = new StatusStore();
  store.applyHook({ hook_event_name: "PermissionRequest", session_id: "s", tool_name: "Bash", tool_input: { command: "secret-command" } }, NOW, "claude");
  store.applyHook({ hook_event_name: "Stop", session_id: "t", last_assistant_message: "秘密の返信" }, NOW, "claude");
  const saved = JSON.stringify(store.export());
  assert.doesNotMatch(saved, /secret-command|秘密の返信/);
});

test("本文はキーの境目で左右に分け、どちらの半分も幅に収める", () => {
  const lines = wrapSeamLines("npx streamdeck restart com.example.plugin と日本語の長い説明文が続きます", 5.6);
  for (const [left, right] of lines) {
    for (const half of [left, right]) {
      assert.ok([...half].reduce((sum, character) => sum + characterWidth(character), 0) <= 5.6, half);
    }
  }
  assert.equal(lines[0]![0], "npx");
  assert.deepEqual(wrapSeamLines("一行目\n二行目", 5.6), [["一行目", ""], ["二行目", ""]]);
});

test("タイルには応答を求める内容を出し、長ければページを切り替える", () => {
  const head = session();
  const prompt = { kind: "permission" as const, heading: "Bash", text: "npm test" };
  const svg = tileContent(head, { position: 1, total: 2, working: 0 }, NOW, prompt);
  assert.match(textOf(svg), /許可待ち/);
  assert.match(textOf(svg), /Bash/);
  assert.match(textOf(svg), /npmtest/);
  // 本文の行は上下のキーの境目(y=144)にかからない。
  for (const match of svg.matchAll(/<text[^>]* y="(\d+)"[^>]* font-size="(\d+)"/g)) {
    const y = Number(match[1]);
    const size = Number(match[2]);
    assert.ok(y < 140 || y - size > 146, `y=${y} size=${size}`);
  }

  const long = { kind: "message" as const, text: "長い返信です。".repeat(20) };
  assert.ok(promptPages(long).length > 1);
  const first = textOf(tileContent(head, { position: 1, total: 2, working: 0 }, 0, long));
  assert.match(first, new RegExp(`1/${promptPages(long).length}ページ`));
  assert.match(textOf(tileContent(head, { position: 1, total: 2, working: 0 }, 5_000, long)), /2\//);

  // 内容がまだ無いときは状態とタスク名を出す。
  assert.match(textOf(tileContent(head, { position: 1, total: 2, working: 0 }, NOW)), /許可待ち.*タスク/);
});
