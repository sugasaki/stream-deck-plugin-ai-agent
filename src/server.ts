import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { parseOrcaPushMessage, type OrcaPushMessage } from "./orca-push";
import { DISPLAY_SESSION_COUNT, type AgentKind, type HookOrigin, StatusStore, type HookPayload } from "./status";

const MAX_BODY_BYTES = 256 * 1024;

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(body);
}

const ORCA_ID_PATTERN = /^[A-Za-z0-9:_-]{1,240}$/;

function orcaHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  const trimmed = text?.trim();
  return trimmed && ORCA_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Orca内で動くエージェントのフックが付けるセッション識別子を読む。 */
export function hookOrigin(request: IncomingMessage): HookOrigin {
  const origin: HookOrigin = {};
  const orcaSessionId = orcaHeader(request, "x-orca-session-id");
  const orcaPaneKey = orcaHeader(request, "x-orca-pane-key");
  if (orcaSessionId) origin.orcaSessionId = orcaSessionId;
  if (orcaPaneKey) origin.orcaPaneKey = orcaPaneKey;
  return origin;
}

export class HookServer {
  readonly #server: Server;

  constructor(
    private readonly store: StatusStore,
    private readonly port: number,
    private readonly onChange: () => void,
    private readonly onHook?: (payload: HookPayload, source: AgentKind | undefined) => void,
    private readonly onOrcaPush?: (message: OrcaPushMessage) => void
  ) {
    this.#server = createServer((request, response) => this.#handle(request, response));
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      this.#server.once("error", onError);
      this.#server.listen(this.port, "127.0.0.1", () => {
        this.#server.off("error", onError);
        resolve();
      });
    });
    this.#server.unref();
    return (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  #handle(request: IncomingMessage, response: ServerResponse): void {
    if (request.method === "GET" && request.url === "/health") {
      const sessions = Array.from(
        { length: DISPLAY_SESSION_COUNT },
        (_, slot) => this.store.sessionSnapshot(slot)
      ).filter(
        (session) => !session.sessionId.startsWith("empty:")
      );
      writeJson(response, 200, { ok: true, status: this.store.snapshot(), sessions });
      return;
    }
    if (request.url === "/orca/push") {
      this.#handleOrcaPush(request, response);
      return;
    }
    const source: AgentKind | undefined =
      request.url === "/hook/claude" ? "claude" : request.url === "/hook/codex" ? "codex" : undefined;
    if (request.method !== "POST" || (request.url !== "/hook" && !source)) {
      writeJson(response, 404, { error: "not_found" });
      return;
    }

    this.#readJson(request, response, (body) => {
      const payload = body as HookPayload;
      const changed = this.store.applyHook(payload, Date.now(), source, hookOrigin(request));
      writeJson(response, 200, {});
      if (changed) this.onChange();
      this.onHook?.(payload, source);
    });
  }

  /**
   * Orca用ブリッジプラグインからの状態通知。
   * ブラウザからの送信(Originヘッダ付き)は受け付けない。JSON以外のContent-Typeも拒否し、
   * ブラウザが事前確認なしに送れる形式で届かないようにする。
   */
  #handleOrcaPush(request: IncomingMessage, response: ServerResponse): void {
    if (request.method !== "POST") {
      writeJson(response, 404, { error: "not_found" });
      return;
    }
    const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (request.headers.origin !== undefined || contentType !== "application/json") {
      writeJson(response, 403, { error: "forbidden" });
      request.resume();
      return;
    }
    this.#readJson(request, response, (body) => {
      const message = parseOrcaPushMessage(body);
      if (!message) {
        writeJson(response, 400, { error: "invalid_message" });
        return;
      }
      writeJson(response, 200, {});
      this.onOrcaPush?.(message);
    });
  }

  #readJson(request: IncomingMessage, response: ServerResponse, onBody: (body: unknown) => void): void {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        writeJson(response, 413, { error: "payload_too_large" });
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (response.writableEnded) return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      } catch {
        writeJson(response, 400, { error: "invalid_json" });
        return;
      }
      try {
        onBody(body);
      } catch {
        // 従来どおり、受け付けられない本文は400で返してサーバーを落とさない。
        if (!response.writableEnded) writeJson(response, 400, { error: "invalid_json" });
      }
    });
    request.on("error", () => {
      if (!response.writableEnded) writeJson(response, 400, { error: "request_error" });
    });
  }
}
