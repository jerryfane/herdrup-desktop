import { concisePromptCaption } from "./chatCommentDisplay";
import type { ChatFile, ChatFileKind } from "./chatFiles";
import { isSecretFilename } from "./chatFilePolicy";
import { isMine } from "./chatJumpMine";
import { TURN_START_KINDS, type Entry } from "./interactionModel";

export interface ToolPrompt { id: string; text: string; time: number; reply?: string }

/** Keep the exact reusable text, not the clock popover's clipped single-line excerpt. */
export function toolPrompts(entries: readonly Entry[]): ToolPrompt[] {
 const prompts: ToolPrompt[] = [];
 let current: ToolPrompt | undefined;
 for (const entry of entries) {
  if (TURN_START_KINDS.has(entry.kind) || entry.kind === "turn_end") current = undefined;
  // History includes unmarked prompts typed at the terminal as well as app
  // sends. Only the jump-to-my-last-send shortcut requires an explicit mark.
  if (isMine(entry, false)) {
   const text = concisePromptCaption(entry.text ?? "");
   if (!text.trim()) continue;
   current = { id: entry.id, time: entry.ts_ms, text };
   prompts.push(current);
  } else if (current && entry.kind === "reply" && !current.reply) current.reply = entry.id;
 }
 return prompts.reverse();
}

export interface PreviewFile { name: string; mime: string; size: number; dataBase64: string; mediaUrl?: string }
export interface AttachmentSource {
 key: string;
 name: string;
 load(): Promise<PreviewFile>;
 open?(): Promise<void>;
 save?(): Promise<void>;
}
export interface Snapshot { path: string; file: PreviewFile; opened: number; attachment?: AttachmentSource }
export type PreviewContentKind = "html" | "markdown" | "image" | "audio" | "video" | "code";

export const PLAYABLE_AUDIO_MIME_RE = /^audio\/(mpeg|mp3|wav|x-wav|ogg|mp4|x-m4a|aac|flac|webm)$/;
export const PLAYABLE_VIDEO_MIME_RE = /^video\/(mp4|webm|ogg|quicktime|x-m4v)$/;
const IMAGE_MIME_RE = /^image\/(png|jpeg|gif|webp)$/;

/** Classify a preview file MIME type so the tools panel shows browser chrome only for HTML. */
export function previewContentKind(mime: string): PreviewContentKind {
 if (mime === "text/html") return "html";
 if (mime === "text/markdown") return "markdown";
 if (IMAGE_MIME_RE.test(mime)) return "image";
 if (PLAYABLE_AUDIO_MIME_RE.test(mime)) return "audio";
 if (PLAYABLE_VIDEO_MIME_RE.test(mime)) return "video";
 return "code";
}

export type ChatToolName = "preview" | "terminal" | "files" | "prompts" | "browser";
const VALID_CHAT_TOOLS: ReadonlySet<string> = new Set<ChatToolName>(["preview", "terminal", "files", "prompts", "browser"]);

export interface PaneToolRequest {
 paneID: string;
 tool: ChatToolName;
 path?: string;
 terminalID?: string;
 url?: string;
 siteID?: string;
 agentName?: string;
 requestedAtMs: number;
}

export interface AgentToolTarget {
 machineID: string;
 session?: string;
 paneID: string;
}

/** Stable per-agent key for remembered tool requests; normalises "default" session to "". */
export function agentToolKey(target: AgentToolTarget): string {
 const session = !target.session || target.session === "default" ? "" : target.session;
 return `${target.machineID}\0${session}\0${target.paneID}`;
}

/** Decode a `pane.tool_requested` payload from either raw server JSON (snake_case)
 *  or the Go/mygo event bridge (camelCase). Returns null on unknown tools or missing/invalid fields. */
export function decodePaneToolRequest(raw: unknown): PaneToolRequest | null {
 if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
 const r = raw as Record<string, unknown>;
 const rawPane = typeof r.pane_id === "string" ? r.pane_id : typeof r.paneID === "string" ? r.paneID : "";
 const paneID = rawPane.trim();
 if (!paneID) return null;

 if (typeof r.tool !== "string" || !VALID_CHAT_TOOLS.has(r.tool)) return null;
 const tool = r.tool as ChatToolName;

 const rawTs = r.requested_at_ms !== undefined ? r.requested_at_ms : r.requestedAtMs;
 let requestedAtMs = 0;
 if (rawTs !== undefined) {
  if (typeof rawTs !== "number" || !Number.isFinite(rawTs) || rawTs < 0) return null;
  requestedAtMs = rawTs;
 }

 if (tool === "preview") {
  if (typeof r.path !== "string") return null;
  const path = r.path.trim();
  if (!path || !path.startsWith("/")) return null;
  return { paneID, tool, path, requestedAtMs };
 }

 if (tool === "terminal") {
  const rawTerm = r.terminal_id !== undefined ? r.terminal_id : r.terminalID;
  if (rawTerm !== undefined && typeof rawTerm !== "string") return null;
  const terminalID = typeof rawTerm === "string" ? rawTerm.trim() : "";
  return terminalID ? { paneID, tool, terminalID, requestedAtMs } : { paneID, tool, requestedAtMs };
 }

 if (tool === "browser") {
  const rawUrl = typeof r.url === "string" ? r.url.trim() : "";
  const rawSiteID = typeof r.site_id === "string" ? r.site_id.trim() : typeof r.siteID === "string" ? r.siteID.trim() : "";
  const rawAgent = typeof r.agent_name === "string" ? r.agent_name.trim() : typeof r.agentName === "string" ? r.agentName.trim() : "";
  return {
   paneID,
   tool,
   ...(rawUrl ? { url: rawUrl } : {}),
   ...(rawSiteID ? { siteID: rawSiteID } : {}),
   ...(rawAgent ? { agentName: rawAgent } : {}),
   requestedAtMs,
  };
 }

 return { paneID, tool, requestedAtMs };
}

export interface ToolRouteContext {
 /** Whether the server advertised capabilities.pane_show_tool. */
 capable: boolean;
 /** Agent key currently on screen (machineID/session/paneID), or null when no agent page is open. */
 activeAgentKey: string | null;
 /** True only when that active agent's Chat view is currently on screen (not Terminal mode or hidden). */
 chatOnScreen: boolean;
}

export type ToolRouteOutcome =
 | { kind: "ignored"; reason: "unsupported" | "invalid" | "stale" }
 | { kind: "open_now"; key: string; request: PaneToolRequest }
 | { kind: "remembered"; key: string; request: PaneToolRequest };

/** Routes incoming `pane.tool_requested` events without ever switching agents or stealing focus.
 *  Requests for the agent whose Chat is on screen open immediately; requests for other agents
 *  or for an agent currently in Terminal mode are remembered until that agent's Chat opens. */
export class ChatToolRouter {
 private readonly pending = new Map<string, PaneToolRequest>();

 route(raw: unknown, scope: { machineID: string; session?: string }, ctx: ToolRouteContext): ToolRouteOutcome {
  if (!ctx.capable) return { kind: "ignored", reason: "unsupported" };
  const request = decodePaneToolRequest(raw);
  if (!request) return { kind: "ignored", reason: "invalid" };
  const key = agentToolKey({ machineID: scope.machineID, session: scope.session, paneID: request.paneID });
  const existing = this.pending.get(key);
  if (existing && request.requestedAtMs > 0 && existing.requestedAtMs > 0 && request.requestedAtMs < existing.requestedAtMs) {
   return { kind: "ignored", reason: "stale" };
  }
  if (ctx.activeAgentKey === key && ctx.chatOnScreen) {
   this.pending.delete(key);
   return { kind: "open_now", key, request };
  }
  this.pending.set(key, request);
  return { kind: "remembered", key, request };
 }

 take(agentKey: string): PaneToolRequest | null {
  const req = this.pending.get(agentKey) ?? null;
  if (req) this.pending.delete(agentKey);
  return req;
 }

 peek(agentKey: string): PaneToolRequest | null {
  return this.pending.get(agentKey) ?? null;
 }

 clear() {
  this.pending.clear();
 }
}

/** A version is a read, not a mention. Never persist file contents or pretend a past
 *  mention can retrieve historical bytes from the current filesystem. */
export class PreviewHistory {
 private versions: Snapshot[] = [];
 private trail: Snapshot[] = [];
 private position = -1;
 get current() { return this.trail[this.position]; }
 get canBack() { return this.position > 0; }
 get canForward() { return this.position + 1 < this.trail.length; }
 get files(): readonly Snapshot[] { return this.versions; }
 /** Latest snapshot per unique path, ordered most-recently-opened first, for open-document tabs. */
 openDocuments(): Snapshot[] {
  const seen = new Set<string>();
  const docs: Snapshot[] = [];
  for (const s of this.versions) {
   if (seen.has(s.path)) continue;
   seen.add(s.path);
   docs.push(s);
  }
  return docs;
 }
 latest(path: string) { return this.versions.find(s => s.path === path); }
 move(delta: -1 | 1) {
  if (this.trail[this.position + delta]) this.position += delta;
 }
 visit(snapshot: Snapshot) {
  if (snapshot === this.current) return;
  this.trail = this.trail.slice(Math.max(0, this.position - 30), this.position + 1);
  this.position = this.trail.push(snapshot) - 1;
 }
 mediaUrls(): string[] {
  const urls = new Set<string>();
  for (const s of this.versions) {
   if (s.file.mediaUrl) urls.add(s.file.mediaUrl);
  }
  return [...urls];
 }
 record(path: string, file: PreviewFile, attachment?: AttachmentSource): string[] {
  const latest = this.latest(path);
  if (latest && latest.file.dataBase64 === file.dataBase64 && latest.file.mediaUrl === file.mediaUrl) {
   this.visit(latest);
   return [];
  }
  const snapshot = { path, file, opened: Date.now(), attachment };
  this.versions.unshift(snapshot);
  this.visit(snapshot);
  let bytes = 0;
  for (const [i, version] of this.versions.entries()) {
   // Streamed media URLs live in the disk cache rather than JS heap memory.
   bytes += version.file.mediaUrl && !version.file.dataBase64 ? 0 : version.file.size;
   if (i > 0 && (bytes > 32 * 1024 * 1024 || i >= 16)) {
    const expired = new Set(this.versions.splice(i));
    this.trail = this.trail.filter(s => !expired.has(s));
    this.position = this.trail.length - 1;
    const stillHeld = new Set(this.mediaUrls());
    const released = new Set<string>();
    for (const s of expired) {
     if (s.file.mediaUrl && !stillHeld.has(s.file.mediaUrl)) released.add(s.file.mediaUrl);
    }
    return [...released];
   }
  }
  return [];
 }
}

/** A file's tab. By path: a reply's card and the server's list each give a file their own id. */
export const fileTabId = (path: string): string => `file:${path}`;

export type RememberedTab =
 | { kind: "file"; file: ChatFile }
 | { kind: "preview"; path: string }
 | { kind: "site"; port: number; label?: string }
 | { kind: "tool"; tool: Exclude<ChatToolName, "preview" | "browser"> };

const EXT_TO_KIND: Readonly<Record<string, ChatFileKind>> = {
 // image
 png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
 svg: "image", bmp: "image", ico: "image", heic: "image", avif: "image", tif: "image", tiff: "image",
 // pdf
 pdf: "pdf",
 // sheet
 csv: "sheet", tsv: "sheet", xlsx: "sheet", xls: "sheet", ods: "sheet", numbers: "sheet",
 // document
 doc: "document", docx: "document", odt: "document", rtf: "document", pages: "document",
 // slides
 ppt: "slides", pptx: "slides", odp: "slides", key: "slides",
 // audio
 mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", aac: "audio", flac: "audio", opus: "audio",
 // video
 mp4: "video", mov: "video", mkv: "video", avi: "video", m4v: "video", webm: "video",
 // page
 html: "page", htm: "page",
 // text / code
 md: "text", mdx: "text", markdown: "text", txt: "text", rst: "text", adoc: "text", tex: "text",
 json: "text", jsonc: "text", jsonl: "text", yaml: "text", yml: "text", toml: "text", ini: "text", xml: "text",
 ts: "text", tsx: "text", js: "text", jsx: "text", mjs: "text", cjs: "text",
 css: "text", scss: "text", py: "text", rs: "text", go: "text", rb: "text",
 java: "text", kt: "text", swift: "text", c: "text", h: "text", cpp: "text", hpp: "text",
 sh: "text", bash: "text", zsh: "text", sql: "text", diff: "text", patch: "text", log: "text",
 // archive
 zip: "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive", xz: "archive", "7z": "archive", rar: "archive",
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
 png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
 pdf: "application/pdf",
 csv: "text/csv", tsv: "text/tab-separated-values",
 xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
 xls: "application/vnd.ms-excel", ods: "application/vnd.oasis.opendocument.spreadsheet",
 doc: "application/msword",
 docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
 odt: "application/vnd.oasis.opendocument.text", rtf: "application/rtf",
 ppt: "application/vnd.ms-powerpoint",
 pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
 odp: "application/vnd.oasis.opendocument.presentation",
 mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", opus: "audio/opus",
 mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm", m4v: "video/x-m4v",
 html: "text/html", htm: "text/html",
 md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json",
 yaml: "application/yaml", yml: "application/yaml", toml: "application/toml", xml: "application/xml",
 zip: "application/zip", tar: "application/x-tar", gz: "application/gzip", tgz: "application/gzip",
};

const KIND_LABELS: Readonly<Record<ChatFileKind, string>> = {
 image: "Image",
 pdf: "PDF",
 sheet: "Table",
 document: "Document",
 slides: "Slides",
 audio: "Audio",
 video: "Video",
 page: "Web page",
 text: "Text",
 archive: "Archive",
 other: "File",
};

function pathExtension(path: string): string {
 const base = path.slice(path.lastIndexOf("/") + 1);
 const dot = base.lastIndexOf(".");
 if (dot <= 0 || dot === base.length - 1) return "";
 return base.slice(dot + 1).toLowerCase();
}

export function classifyFileKind(path: string, mime?: string): ChatFileKind {
 const m = (mime ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
 if (m === "application/pdf") return "pdf";
 if (m === "text/html") return "page";
 if (m.startsWith("image/")) return "image";
 if (m.startsWith("audio/")) return "audio";
 if (m.startsWith("video/")) return "video";
 if (m === "text/csv" || m === "text/tab-separated-values" || m.includes("spreadsheet") || m.includes("ms-excel")) return "sheet";
 if (m.includes("wordprocessingml") || m === "application/msword" || m.includes("opendocument.text") || m === "application/rtf") return "document";
 if (m.includes("presentation") || m.includes("powerpoint")) return "slides";
 if (m === "application/zip" || m === "application/gzip" || m === "application/x-tar" || m === "application/x-7z-compressed") return "archive";
 const ext = pathExtension(path);
 if (ext && EXT_TO_KIND[ext]) return EXT_TO_KIND[ext]!;
 if (m.startsWith("text/") || m === "application/json" || m === "application/xml") return "text";
 return "other";
}

export function inferMimeFromPath(path: string): string {
 const ext = pathExtension(path);
 if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!;
 const kind = EXT_TO_KIND[ext];
 if (kind === "text") return "text/plain";
 return "application/octet-stream";
}

export function fileKindLabel(kind: ChatFileKind): string {
 return KIND_LABELS[kind];
}

const WEEKDAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const SHORT_DATE_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

export function formatFileDateLabel(ms: number, now = new Date()): string {
 if (!ms) return "";
 const d = new Date(ms);
 const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
 const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
 const diffDays = Math.round((startOfToday - startOfDay) / 86_400_000);
 if (diffDays === 0) return "today";
 if (diffDays === 1) return "yesterday";
 if (diffDays > 1 && diffDays < 7) return WEEKDAY_FMT.format(d);
 return SHORT_DATE_FMT.format(d);
}

export function formatChatFileSubtitle(file: Pick<ChatFile, "kind" | "namedAt">, now = new Date()): string {
 const parts = [fileKindLabel(file.kind)];
 const date = formatFileDateLabel(file.namedAt, now);
 if (date) parts.push(date);
 return parts.join(", ");
}

const REPLY_SECRET_EXT = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ovpn", "ppk", "htpasswd", "secret", "secrets"]);
const REPLY_WEB_TLDS = new Set(["com", "org", "net", "io", "dev", "app", "ai", "co", "edu", "gov", "uk", "de", "fr", "me", "gg", "tv"]);
const REPLY_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const REPLY_LINE_SUFFIX_RE = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/i;

function normalizeMentionPath(raw: string): string | null {
 let s = raw.trim();
 if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
 if (!s || s.length > 4096) return null;
 if (s.toLowerCase().startsWith("file://")) {
  const rest = s.slice(7);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const auth = rest.slice(0, slash).toLowerCase();
  if (auth !== "" && auth !== "localhost") return null;
  try { s = decodeURIComponent(rest.slice(slash)); } catch { return null; }
 } else if (REPLY_SCHEME_RE.test(s.replace(REPLY_LINE_SUFFIX_RE, ""))) {
  return null;
 }
 const hashIdx = s.indexOf("#");
 if (hashIdx >= 0) s = s.slice(0, hashIdx);
 const qIdx = s.indexOf("?");
 if (qIdx >= 0) s = s.slice(0, qIdx);
 s = s.replace(REPLY_LINE_SUFFIX_RE, "");
 if (!s || s.endsWith("/") || s.includes("\\") || s.startsWith("//") || s.includes("@")) return null;
 if (/(?:^|\/)\$(?:[a-zA-Z_]|\{)/.test(s)) return null;

 let prefix = "";
 let body = s;
 if (s.startsWith("/")) { prefix = "/"; body = s.slice(1); }
 else if (s.startsWith("~/")) { prefix = "~/"; body = s.slice(2); }
 else { while (body.startsWith("./")) body = body.slice(2); }
 if (!body) return null;

 const segments = body.split("/").filter(Boolean);
 if (segments.length === 0) return null;
 for (const seg of segments) {
  if (seg === "." || seg === ".." || seg.startsWith(".")) return null;
  if (/[<>"|?*`\s]/.test(seg)) return null;
 }
 if (prefix === "" && segments.length > 1) {
  const first = segments[0]!.toLowerCase();
  const dot = first.lastIndexOf(".");
  if (first.startsWith("www.") || (dot > 0 && REPLY_WEB_TLDS.has(first.slice(dot + 1)))) return null;
 }
 const base = segments[segments.length - 1]!;
 if (isSecretFilename(base)) return null;
 const dot = base.lastIndexOf(".");
 if (dot <= 0 || dot === base.length - 1) return null;
 const ext = base.slice(dot + 1).toLowerCase();
 if (REPLY_SECRET_EXT.has(ext) || !EXT_TO_KIND[ext]) return null;
 return prefix + segments.join("/");
}

function stripFencedCodeBlocks(text: string): string {
 return text.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g, "\n");
}

export function formatChatFileTitle(path: string): string {
 const base = path.slice(path.lastIndexOf("/") + 1) || path;
 const dot = base.lastIndexOf(".");
 const stem = dot > 0 ? base.slice(0, dot) : base;
 const cleaned = stem.replace(/[-_]+/g, " ").trim();
 if (!cleaned) return base;
 return cleaned[0]!.toUpperCase() + cleaned.slice(1);
}

function defaultTitleForPath(path: string): string {
 return formatChatFileTitle(path);
}

const MD_LINK_OR_IMG_RE = /(!?)\[([^\]]*)\]\(([^)\n]+)\)/g;
const INLINE_PATH_RE = /(?:^|[\s(`"'\u201c\u2018([{,;])((?:\/|~\/|\.\/)?(?:[A-Za-z0-9_][\w.-]*\/)*[A-Za-z0-9_][\w.-]*\.[A-Za-z0-9]{1,8}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)/g;

/** Fallback for when the server does not advertise `agent_files`: extract files the
 *  agent named in its replies (links, images, inline paths) plus any `pane.show_tool` paths.
 *  Never scans thinking, tool output, or user messages. Newest mention wins, newest first. */
export function extractChatFilesFromEntries(
 entries: readonly Entry[],
 scope: { paneId: string; hostId: string; viewToken?: string },
 extraToolPaths?: readonly { path: string; namedAt: number; title?: string }[],
): ChatFile[] {
 const byPath = new Map<string, { file: ChatFile; order: number }>();
 let order = 0;

 const record = (rawPath: string, namedAt: number, explicitTitle?: string) => {
  const path = normalizeMentionPath(rawPath);
  if (!path) return;
  const kind = classifyFileKind(path);
  const mime = inferMimeFromPath(path);
  const cleanTitle = explicitTitle?.trim();
  const useExplicit = !!cleanTitle && cleanTitle !== path && !cleanTitle.includes("/");
  const prev = byPath.get(path);
  const ts = namedAt || prev?.file.namedAt || 0;
  const title = useExplicit ? cleanTitle! : (prev?.file.title ?? defaultTitleForPath(path));
  byPath.set(path, {
   order: ++order,
   file: {
    id: `chatfile:${scope.paneId}:${path}`,
    title,
    path,
    kind,
    mime,
    namedAt: Math.max(ts, prev?.file.namedAt ?? 0),
    exists: true,
    paneId: scope.paneId,
    hostId: scope.hostId,
    ...(scope.viewToken ? { viewToken: scope.viewToken } : {}),
   },
  });
 };

 for (const entry of entries) {
  if (entry.kind !== "reply" || !entry.text) continue;
  const text = stripFencedCodeBlocks(entry.text);
  const ts = entry.ts_ms || 0;

  MD_LINK_OR_IMG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MD_LINK_OR_IMG_RE.exec(text)) !== null) {
   const label = m[2] ?? "";
   const rawTarget = (m[3] ?? "").trim().replace(/\s+"[^"]*"$/, "");
   record(rawTarget, ts, label);
  }

  INLINE_PATH_RE.lastIndex = 0;
  while ((m = INLINE_PATH_RE.exec(text)) !== null) {
   const raw = m[1] ?? "";
   record(raw, ts);
  }
 }

 if (extraToolPaths) {
  for (const item of extraToolPaths) {
   record(item.path, item.namedAt, item.title);
  }
 }

 return [...byPath.values()]
  .sort((a, b) => (b.file.namedAt - a.file.namedAt) || (b.order - a.order))
  .map(v => v.file);
}
