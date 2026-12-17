import { renderAgentIcon } from "./agent-icons";
import { AGENT_THEMES, attentionIndicator, characterWidth, escapeXml, workingIndicator } from "./render";
import type { AgentPrompt } from "./agent-prompt";
import type { AttentionReason, SessionStatus } from "./status";

/**
 * 確認待ちキュー型のキー画像。
 * 「次の1件」は2×2キーで1枚の288px四方のタイルとして描き、各キーには自分の4分の1を渡す。
 */

export type TileQuadrant = "top-left" | "top-right" | "bottom-left" | "bottom-right";

const TILE = 288;
const KEY = 144;
const BACKGROUND = "#050608";
const TEXT = "#FFFFFF";
const ATTENTION_TEXT = "#00E5FF";
const ATTENTION_MARK = "#FF3355";
const WORKING_TEXT = "#69E6A6";
const MUTED = "#8A9099";
const FONT = "Arial,sans-serif";

const REASON_LABELS: Record<AttentionReason, string> = {
  permission: "許可待ち",
  input: "入力待ち",
  completion: "返信完了"
};

const QUADRANT_ORIGIN: Record<TileQuadrant, [number, number]> = {
  "top-left": [0, 0],
  "top-right": [KEY, 0],
  "bottom-left": [0, KEY],
  "bottom-right": [KEY, KEY]
};

function dataUri(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** 表示幅(全角1、半角0.55)で折り返す。入りきらなければ最終行を「…」で切る。 */
export function wrapLines(value: string, maxWidth: number, maxLines: number): string[] {
  const characters = [...value.replace(/\s+/g, " ").trim()];
  const lines: string[] = [];
  let start = 0;
  while (start < characters.length && lines.length < maxLines) {
    let width = 0;
    let end = start;
    while (end < characters.length) {
      const next = width + characterWidth(characters[end]!);
      if (next > maxWidth) break;
      width = next;
      end++;
    }
    if (end === start) end++;
    lines.push(characters.slice(start, end).join("").trim());
    start = end;
  }
  if (start < characters.length && lines.length > 0) {
    const last = [...lines[lines.length - 1]!];
    while (last.length > 0 && last.reduce((sum, character) => sum + characterWidth(character), 1) > maxWidth) last.pop();
    lines[lines.length - 1] = `${last.join("")}…`;
  }
  return lines;
}

export function waitingFor(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "たった今";
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60 ? `${minutes % 60}分` : ""}`;
  return `${Math.floor(hours / 24)}日`;
}

/**
 * 2つのキーにまたがる1行を、キーの境目で左右に分けて置く。
 * 実機ではキーの間に隙間があるため、1つの文字が境目をまたぐと欠けて読めなくなる。
 * 左半分は左のキーの右端に、右半分は右のキーの左端に寄せる。
 */
export function seamText(line: string | [string, string], y: number, size: number, fill: string, weight = 800): string {
  if (Array.isArray(line)) return seamParts(line[0], line[1], y, size, fill, weight);
  const characters = [...line];
  const total = characters.reduce((sum, character) => sum + characterWidth(character), 0);
  let split = 0;
  let width = 0;
  while (split < characters.length) {
    const next = width + characterWidth(characters[split]!);
    if (Math.abs(total / 2 - next) > Math.abs(total / 2 - width)) break;
    width = next;
    split++;
  }
  return seamParts(characters.slice(0, split).join(""), characters.slice(split).join(""), y, size, fill, weight);
}

function seamParts(leftText: string, rightText: string, y: number, size: number, fill: string, weight: number): string {
  const left = escapeXml(leftText.trimEnd());
  const right = escapeXml(rightText.trimStart());
  const attributes = `fill="${fill}" font-size="${size}" font-weight="${weight}" font-family="${FONT}"`;
  return `<text x="${KEY - SEAM_PADDING}" y="${y}" text-anchor="end" ${attributes}>${left}</text>` +
    `<text x="${KEY + SEAM_PADDING}" y="${y}" text-anchor="start" ${attributes}>${right}</text>`;
}

const SEAM_PADDING = 7;

/** 左右のキーにまたがる1行。左半分と右半分。 */
export type SeamLine = [string, string];

function takeWidth(characters: readonly string[], start: number, maxWidth: number): number {
  let width = 0;
  let end = start;
  while (end < characters.length && characters[end] !== "\n") {
    const next = width + characterWidth(characters[end]!);
    if (next > maxWidth) break;
    width = next;
    end++;
  }
  // 英単語やパスの途中で切れるなら、直前の空白か「/」の後ろまで戻す(戻りすぎる場合は戻さない)。
  const word = /[A-Za-z0-9_.-]/;
  if (end < characters.length && end > start && word.test(characters[end]!) && word.test(characters[end - 1]!)) {
    let space = end - 1;
    while (space > start && characters[space] !== " " && characters[space] !== "/") space--;
    if (space > start + (end - start) * 0.25) end = space + 1;
  }
  return end === start && start < characters.length && characters[start] !== "\n" ? start + 1 : end;
}

/**
 * 本文を、キーの境目で左右に分けた行の並びにする。
 * 1行は「左のキーに入るだけ」→「右のキーに入るだけ」の順に詰める。改行は行の区切りとして残す。
 */
export function wrapSeamLines(value: string, halfWidth: number): SeamLine[] {
  const lines: SeamLine[] = [];
  for (const paragraph of value.split("\n")) {
    const characters = [...paragraph.trim()];
    let start = 0;
    if (characters.length === 0) continue;
    while (start < characters.length) {
      const middle = takeWidth(characters, start, halfWidth);
      const end = takeWidth(characters, middle, halfWidth);
      lines.push([characters.slice(start, middle).join("").trim(), characters.slice(middle, end).join("").trim()]);
      start = end;
      while (characters[start] === " ") start++;
    }
  }
  return lines;
}

function seamLeftAligned(line: SeamLine, y: number, size: number, fill: string, weight: number): string {
  const attributes = `fill="${fill}" font-size="${size}" font-weight="${weight}" font-family="${FONT}"`;
  return `<text x="${BODY_MARGIN}" y="${y}" ${attributes}>${escapeXml(line[0])}</text>` +
    `<text x="${KEY + SEAM_PADDING}" y="${y}" ${attributes}>${escapeXml(line[1])}</text>`;
}

const BODY_MARGIN = 24;
const BODY_SIZE = 20;
/** 本文の各行のベースライン。上下のキーの境目(y=144)をまたがないよう、1行目だけ上のキーに置き、下の足元の文字とも離す。 */
const BODY_BASELINES = [132, 176, 204, 232];
const BODY_LINES = BODY_BASELINES.length;
/** 1つのキーに入る本文の幅(全角1文字=1)。 */
const BODY_HALF_WIDTH = (KEY - SEAM_PADDING - BODY_MARGIN) / BODY_SIZE;
/** 本文が入りきらないとき、次のページへ切り替える間隔。 */
export const PROMPT_PAGE_MS = 5_000;

const PROMPT_LABELS: Record<AgentPrompt["kind"], string> = {
  permission: "許可待ち",
  question: "質問",
  message: "返信"
};

/** 本文の行(選択肢を含む)を、1ページに入る行数ずつに分ける。 */
export function promptPages(prompt: AgentPrompt): SeamLine[][] {
  const options = (prompt.options ?? []).map((option, index) => `${index + 1}. ${option}`);
  const body = [prompt.text, ...options].filter(Boolean).join("\n");
  const lines = wrapSeamLines(body, BODY_HALF_WIDTH);
  const pages: SeamLine[][] = [];
  for (let index = 0; index < lines.length; index += BODY_LINES) pages.push(lines.slice(index, index + BODY_LINES));
  return pages;
}

/** 288px四方のタイル全体のSVG本体。文字はどれもキーの境目(縦横とも144px)をまたがない。 */
export function tileContent(
  head: SessionStatus | undefined,
  info: { position: number; total: number; working: number },
  now: number,
  prompt?: AgentPrompt
): string {
  if (!head) {
    return `<rect x="3" y="3" width="282" height="282" rx="26" fill="${BACKGROUND}" stroke="${AGENT_THEMES.neutral.border}" stroke-width="5"/>
  <circle cx="144" cy="80" r="34" fill="none" stroke="${WORKING_TEXT}" stroke-width="7"/>
  <path d="M127 80l12 12 22-24" fill="none" stroke="${WORKING_TEXT}" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  ${seamText(["確認待ち", "なし"], 196, 32, TEXT, 900)}
  ${seamText(["作業中", `${info.working}件`], 240, 24, WORKING_TEXT, 700)}`;
  }

  const reason = head.attentionReason ?? "input";
  const blocking = reason !== "completion";
  const frame = AGENT_THEMES[head.agent].border;
  // 止まっているもの(許可待ち・入力待ち)は太い赤枠で、返信完了より目立たせる。
  const border = blocking ? ATTENTION_MARK : frame;
  const borderWidth = blocking ? 10 : 6;
  const footerColor = blocking ? ATTENTION_TEXT : TEXT;
  const header = `<rect x="5" y="5" width="278" height="278" rx="26" fill="${BACKGROUND}" stroke="${border}" stroke-width="${borderWidth}"/>
  <rect x="14" y="14" width="260" height="260" rx="20" fill="none" stroke="${frame}" stroke-width="2" opacity="0.7"/>
  ${renderAgentIcon(head.agent, frame, 22, 22, 28)}
  <text x="54" y="42" fill="${TEXT}" font-size="16" font-weight="800" letter-spacing="1" font-family="${FONT}">${head.agent === "codex" ? "CODEX" : "CLAUDE"}</text>
  <text x="264" y="42" text-anchor="end" fill="${MUTED}" font-size="16" font-weight="800" font-family="${FONT}">${info.position}/${info.total}件</text>`;
  const waiting = `<text x="${KEY / 2 + 6}" y="272" text-anchor="middle" fill="${footerColor}" font-size="15" font-weight="800" font-family="${FONT}">待ち ${escapeXml(waitingFor(now - head.updatedAt))}</text>`;

  const pages = prompt ? promptPages(prompt) : [];
  if (!prompt || pages.length === 0) {
    // 内容がまだ無い(読み込み中・取得できない)ときは、従来どおり状態とタスク名を大きく出す。
    const lines = wrapLines(head.task, 7.6, 3);
    const lineY = lines.length === 1 ? [200] : lines.length === 2 ? [188, 222] : [176, 210, 244];
    const taskText = lines.map((line, index) => seamText(line, lineY[index]!, 26, TEXT)).join("");
    return `${header}
  ${attentionIndicator(now, head.updatedAt, 34, 102)}
  ${seamText(REASON_LABELS[reason], 118, 42, ATTENTION_TEXT, 900)}
  ${taskText}
  ${waiting}
  <text x="${KEY + KEY / 2 - 6}" y="272" text-anchor="middle" fill="${footerColor}" font-size="15" font-weight="800" font-family="${FONT}">長押しで確認済</text>`;
  }

  const pageIndex = Math.floor(now / PROMPT_PAGE_MS) % pages.length;
  // 見出しは右のキーに収まる長さで切る。見出しが無ければ状態名を左のキーにまとめて置く。
  const heading = prompt.heading ? wrapLines(prompt.heading, (KEY - SEAM_PADDING - 22) / 24, 1)[0] ?? "" : "";
  const label: SeamLine = [PROMPT_LABELS[prompt.kind], heading];
  const task = wrapLines(head.task, BODY_HALF_WIDTH * 2 * (BODY_SIZE / 16), 1)[0] ?? "";
  const body = pages[pageIndex]!
    .map((line, index) => seamLeftAligned(line, BODY_BASELINES[index]!, BODY_SIZE, TEXT, 700))
    .join("");
  const pageLabel = pages.length > 1 ? `${pageIndex + 1}/${pages.length}ページ` : "長押しで確認済";
  return `${header}
  ${attentionIndicator(now, head.updatedAt, 26, 70)}
  ${seamText(label, 78, 24, ATTENTION_TEXT, 900)}
  ${seamText(task, 104, 16, MUTED, 700)}
  ${body}
  ${waiting}
  <text x="${KEY + KEY / 2 - 6}" y="272" text-anchor="middle" fill="${footerColor}" font-size="15" font-weight="800" font-family="${FONT}">${pageLabel}</text>`;
}

/** タイルのうち、1つのキーに当たる4分の1を切り出す。 */
export function renderTileQuadrant(content: string, quadrant: TileQuadrant): string {
  const [x, y] = QUADRANT_ORIGIN[quadrant];
  return dataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${KEY}" height="${KEY}" viewBox="${x} ${y} ${KEY} ${KEY}" data-tile="${quadrant}"><rect x="0" y="0" width="${TILE}" height="${TILE}" fill="#000"/>${content}</svg>`
  );
}

function keySvg(border: string, body: string): string {
  return dataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect x="2" y="2" width="140" height="140" rx="20" fill="${BACKGROUND}" stroke="${border}" stroke-width="3.5"/>
  ${body}
</svg>`);
}

/** 「次へ」キー: 先頭を後回しにする。残り件数を出す。 */
export function renderSkipKey(total: number): string {
  const enabled = total >= 2;
  const color = enabled ? ATTENTION_TEXT : MUTED;
  return keySvg(enabled ? ATTENTION_MARK : AGENT_THEMES.neutral.border, `
  <path d="M38 34l26 22-26 22M70 34l26 22-26 22" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="72" y="108" text-anchor="middle" fill="${TEXT}" font-size="20" font-weight="800" font-family="${FONT}">${enabled ? "次へ" : "次なし"}</text>
  <text x="72" y="132" text-anchor="middle" fill="${color}" font-size="16" font-weight="700" font-family="${FONT}">確認待ち ${total}件</text>`);
}

/** 「待ち2番目」キー: キューの2番目を小さく出す。 */
export function renderUpNextKey(session: SessionStatus | undefined, now: number): string {
  if (!session) {
    return keySvg(AGENT_THEMES.neutral.border, `
  <text x="72" y="40" text-anchor="middle" fill="${MUTED}" font-size="14" font-weight="700" font-family="${FONT}">その次</text>
  <text x="72" y="84" text-anchor="middle" fill="${MUTED}" font-size="18" font-weight="700" font-family="${FONT}">なし</text>`);
  }
  const reason = session.attentionReason ?? "input";
  const lines = wrapLines(session.task, 6.8, 3).map(escapeXml);
  return keySvg(AGENT_THEMES[session.agent].border, `
  ${renderAgentIcon(session.agent, AGENT_THEMES[session.agent].border, 10, 7, 16)}
  <text x="31" y="19" fill="${MUTED}" font-size="14" font-weight="700" font-family="${FONT}">その次</text>
  ${attentionIndicator(now, session.updatedAt, 26, 38)}
  <text x="80" y="44" text-anchor="middle" fill="${ATTENTION_TEXT}" font-size="16" font-weight="800" font-family="${FONT}">${REASON_LABELS[reason]}</text>
  ${lines.map((line, index) => `<text x="72" y="${68 + index * 21}" text-anchor="middle" fill="${TEXT}" font-size="16" font-weight="700" font-family="${FONT}">${line}</text>`).join("")}
  <text x="72" y="134" text-anchor="middle" fill="${TEXT}" font-size="14" font-weight="700" font-family="${FONT}">待ち ${escapeXml(waitingFor(now - session.updatedAt))}</text>`);
}

/** 「作業中」キー: 件数と、最近更新された作業中タスク。 */
export function renderWorkingKey(working: readonly SessionStatus[], now: number): string {
  const latest = working[0];
  const color = latest ? AGENT_THEMES[latest.agent].border : AGENT_THEMES.neutral.border;
  const lines = latest ? wrapLines(latest.task, 6.8, 2).map(escapeXml) : [];
  return keySvg(color, `
  ${latest ? workingIndicator(color, now, 30, 38) : `<circle cx="30" cy="38" r="9" fill="none" stroke="${color}" stroke-width="3" opacity="0.4"/>`}
  <text x="88" y="46" text-anchor="middle" fill="${WORKING_TEXT}" font-size="20" font-weight="800" font-family="${FONT}">作業中 ${working.length}</text>
  ${lines.map((line, index) => `<text x="72" y="${86 + index * 22}" text-anchor="middle" fill="${TEXT}" font-size="16" font-weight="700" font-family="${FONT}">${line}</text>`).join("")}
  ${latest ? "" : `<text x="72" y="96" text-anchor="middle" fill="${MUTED}" font-size="16" font-weight="700" font-family="${FONT}">なし</text>`}`);
}
