import streamDeck from "@elgato/streamdeck";

import { promptFromOrcaRead } from "./agent-prompt";
import { ClaudeOrcaOriginResolver } from "./claude-orca-origin";
import { ClaudeRemoteTitleResolver } from "./claude-remote-title";
import { ClaudeTaskNameResolver } from "./claude-task-name";
import { CodexTaskMonitor } from "./codex-task-monitor";
import { StatePersistence } from "./persistence";
import {
  createOrcaCommandRunner,
  focusOrcaSession,
  OrcaAgentMonitor,
  orcaSessionFromAgent
} from "./orca";
import { ORCA_PUSH_RECONCILE_MS, OrcaPushOverlay } from "./orca-push";
import { createQueueActions, QueueContext, refreshQueueActions } from "./queue-action";
import { HookServer } from "./server";
import { SessionAppActivator } from "./session-app";
import { hookSessionKey, StatusStore } from "./status";
import { CombinedUsageProvider } from "./usage";
import { CombinedUsageAction } from "./usage-action";
import {
  ClaudeStatusAction,
  CodexStatusAction,
  Session1Action,
  Session2Action,
  Session3Action,
  Session4Action,
  Session5Action,
  Session6Action,
  Session7Action,
  Session8Action,
  Session9Action,
  Session10Action,
  Session11Action,
  Session12Action,
  Session13Action,
  UnifiedStatusAction
} from "./status-action";

const HOOK_PORT = 37_654;
const store = new StatusStore();
const persistence = new StatePersistence();
const claudeRemoteTitles = new ClaudeRemoteTitleResolver();
const claudeTaskNames = new ClaudeTaskNameResolver();
const claudeOrcaOrigins = new ClaudeOrcaOriginResolver();
const usageProvider = new CombinedUsageProvider({
  onError: (provider, error) =>
    streamDeck.logger.error(`Could not read ${provider} usage: ${String(error)}`)
});
const usageAction = new CombinedUsageAction(usageProvider);
const orcaCommand = createOrcaCommandRunner();
const orcaPush = new OrcaPushOverlay();
const sessionAppActivator = new SessionAppActivator({
  focusOrcaSession: (session, openApp) =>
    focusOrcaSession(session, orcaCommand, openApp, (error) =>
      streamDeck.logger.debug(`Could not focus the Orca task precisely: ${String(error)}`)
    ),
  onError: (error) => streamDeck.logger.error(`Could not activate session app: ${String(error)}`)
});
const saveState = () => {
  void persistence.save(store).catch((error: unknown) =>
    streamDeck.logger.error(`Could not save session state: ${String(error)}`)
  );
};

streamDeck.logger.setLevel("info");
try {
  if (await persistence.load(store)) streamDeck.logger.info("Restored the previous session state");
} catch (error: unknown) {
  streamDeck.logger.error(`Could not restore session state: ${String(error)}`);
}

const statusActions = [
  new UnifiedStatusAction(store, saveState),
  new ClaudeStatusAction(store, saveState),
  new CodexStatusAction(store, saveState),
  new Session1Action(store, sessionAppActivator, saveState),
  new Session2Action(store, sessionAppActivator, saveState),
  new Session3Action(store, sessionAppActivator, saveState),
  new Session4Action(store, sessionAppActivator, saveState),
  new Session5Action(store, sessionAppActivator, saveState),
  new Session6Action(store, sessionAppActivator, saveState),
  new Session7Action(store, sessionAppActivator, saveState),
  new Session8Action(store, sessionAppActivator, saveState),
  new Session9Action(store, sessionAppActivator, saveState),
  new Session10Action(store, sessionAppActivator, saveState),
  new Session11Action(store, sessionAppActivator, saveState),
  new Session12Action(store, sessionAppActivator, saveState),
  new Session13Action(store, sessionAppActivator, saveState)
];
const refreshClaudeTaskName = async (sessionId: string, transcriptPath?: string): Promise<void> => {
  try {
    const [remoteResult, transcriptResult] = await Promise.allSettled([
      claudeRemoteTitles.resolve(sessionId),
      claudeTaskNames.resolve(sessionId, transcriptPath)
    ]);
    if (remoteResult.status === "rejected") {
      streamDeck.logger.debug(`Could not read Claude remote title: ${String(remoteResult.reason)}`);
    }
    if (transcriptResult.status === "rejected") throw transcriptResult.reason;
    const taskName = remoteResult.status === "fulfilled" && remoteResult.value
      ? remoteResult.value
      : transcriptResult.value;
    if (!taskName || !store.updateSessionTask(`claude:${sessionId}`, taskName)) return;
    saveState();
    await refreshKeys();
  } catch (error: unknown) {
    streamDeck.logger.error(`Could not read Claude task name: ${String(error)}`);
  }
};
const refreshClaudeOrcaOrigin = async (sessionId: string): Promise<void> => {
  const key = `claude:${sessionId}`;
  const session = store.export().find((candidate) => candidate.sessionId === key);
  if (!session || session.orcaSessionId !== undefined || session.orcaPaneKey !== undefined) return;
  try {
    const origin = await claudeOrcaOrigins.resolve(sessionId);
    if (!origin || !store.setSessionOrigin(key, origin)) return;
    saveState();
    await refreshKeys();
  } catch (error: unknown) {
    streamDeck.logger.debug(`Could not read the Orca origin of a Claude session: ${String(error)}`);
  }
};
const hookServer = new HookServer(store, HOOK_PORT, () => {
  saveState();
  void refreshKeys().catch((error: unknown) =>
    streamDeck.logger.error(String(error))
  );
}, (payload, source) => {
  // 応答を求める内容(許可を求めるコマンド・質問・返信)はメモリ上だけに置く。保存もログ出力もしない。
  const sessionKey = hookSessionKey(payload, source);
  const orcaSessionId = store.export().find((session) => session.sessionId === sessionKey)?.orcaSessionId;
  if (queueContext.prompts.applyHook(sessionKey, payload, orcaSessionId)) {
    void refreshQueueActions(queueContext, queueActions).catch((error: unknown) =>
      streamDeck.logger.error(String(error))
    );
  }
  // Stream Deck Bridgeが動いている間は、Orcaの状態変化はプッシュで届くのでCLIを読まない。
  if (!orcaPush.isActive()) orcaAgentMonitor.pollSoon();
  if (source !== "claude" || typeof payload.session_id !== "string") return;
  void refreshClaudeOrcaOrigin(payload.session_id);
  void refreshClaudeTaskName(
    payload.session_id,
    typeof payload.transcript_path === "string" ? payload.transcript_path : undefined
  );
}, (message) => {
  const result = orcaPush.apply(message);
  if (result === "connected") {
    streamDeck.logger.info("Receiving Orca task status from the Stream Deck Bridge plugin");
  }
  if (result === "changed") syncOrcaSessions();
  // 接続し直したときと、CLIの一覧に無い新しいタスクは、CLIで一覧ごと読み直す。
  if (result === "connected" || result === "unknown") orcaAgentMonitor.pollSoon(0);
});
const codexTaskMonitor = new CodexTaskMonitor(
  (sessions) => {
    if (!store.syncAgentSessions("codex", sessions)) return;
    saveState();
    void refreshKeys().catch((error: unknown) =>
      streamDeck.logger.error(String(error))
    );
  },
  (error) => streamDeck.logger.error(`Could not read Codex task state: ${String(error)}`)
);

const syncOrcaSessions = (): void => {
  if (!store.syncOrcaSessions(orcaPush.agents()?.map(orcaSessionFromAgent))) return;
  saveState();
  void refreshKeys().catch((error: unknown) =>
    streamDeck.logger.error(String(error))
  );
};
const orcaAgentMonitor = new OrcaAgentMonitor(
  (agents) => {
    orcaPush.setBaseline(agents);
    syncOrcaSessions();
  },
  (error) => streamDeck.logger.info(`Orca task list is unavailable; using hooks only: ${String(error)}`),
  {
    runCommand: orcaCommand,
    // プッシュが届いている間は、CLIは取りこぼしの照合だけに使う。
    scheduledIntervalMs: (now) => (orcaPush.isActive(now) ? ORCA_PUSH_RECONCILE_MS : 0)
  }
);

/** 一覧型と確認待ちキュー型のキーを、同じ時点の状態で描き直す。 */
function refreshKeys(): Promise<unknown> {
  queueContext.prompts.retain(store.export());
  return Promise.all([
    ...statusActions.map((statusAction) => statusAction.refresh()),
    refreshQueueActions(queueContext, queueActions)
  ]);
}

// 確認待ちキュー型のキー。一覧型(statusActions)とは別のアクションで、プロファイルでどちらかを選ぶ。
const queueContext = new QueueContext(
  store,
  sessionAppActivator,
  () => {
    saveState();
    void refreshKeys().catch((error: unknown) => streamDeck.logger.error(String(error)));
  },
  undefined,
  // フックが届かないOrcaのタスクは、最後の発言をOrcaから読む。失敗の理由も本文も記録しない。
  async (session) =>
    session.orcaSessionId
      ? promptFromOrcaRead(
        await orcaCommand(["agent", "read", session.orcaSessionId, "--limit", "6"]),
        session.attentionReason ?? "input"
      )
      : undefined
);
const queueActions = createQueueActions(queueContext);

for (const statusAction of statusActions) streamDeck.actions.registerAction(statusAction);
for (const queueAction of queueActions) streamDeck.actions.registerAction(queueAction);
streamDeck.actions.registerAction(usageAction);
streamDeck.connect();
codexTaskMonitor.start();
orcaAgentMonitor.start();
for (const session of store.export()) {
  if (session.agent === "claude" && session.sessionId.startsWith("claude:")) {
    void refreshClaudeOrcaOrigin(session.sessionId.slice("claude:".length));
    void refreshClaudeTaskName(session.sessionId.slice("claude:".length));
  }
}

const claudeTitleTimer = setInterval(() => {
  for (const session of store.export()) {
    if (session.agent === "claude" && session.sessionId.startsWith("claude:")) {
      void refreshClaudeOrcaOrigin(session.sessionId.slice("claude:".length));
      void refreshClaudeTaskName(session.sessionId.slice("claude:".length));
    }
  }
}, 15_000);
claudeTitleTimer.unref();

hookServer
  .start()
  .then((port) => streamDeck.logger.info(`Claude Code hook server is listening on 127.0.0.1:${port}`))
  .catch((error: unknown) => streamDeck.logger.error(`Could not start hook server: ${String(error)}`));

const refreshTimer = setInterval(() => {
  void refreshKeys().catch((error: unknown) =>
    streamDeck.logger.error(String(error))
  );
}, 200);
refreshTimer.unref();

const usageRefreshTimer = setInterval(() => {
  void usageAction.refresh().catch((error: unknown) =>
    streamDeck.logger.error(`Could not refresh usage: ${String(error)}`)
  );
}, 60_000);
usageRefreshTimer.unref();
