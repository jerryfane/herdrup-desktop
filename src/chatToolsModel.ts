import { parseAttachmentPrompt } from "./chatAttachments";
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
   const raw = entry.text ?? "";
   const text = parseAttachmentPrompt(raw)?.caption ?? raw;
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

export type ChatToolName = "preview" | "terminal" | "files" | "prompts";
const VALID_CHAT_TOOLS: ReadonlySet<string> = new Set<ChatToolName>(["preview", "terminal", "files", "prompts"]);

export interface PaneToolRequest {
 paneID: string;
 tool: ChatToolName;
 path?: string;
 terminalID?: string;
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
