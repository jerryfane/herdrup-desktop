// Guest and AI app (MCP) messages in a chat: normalized once where transcript pages enter the
// client so every consumer (bubble, search, copy, prompt history, jump, "mine" marks, outbox
// reconciliation) sees a guest author and the text without the legacy MCP label.
import { initial } from "./agentPresentation";
import type { Viewer } from "./guestAnswersModel";
import type { Entry, TranscriptPage } from "./interactionModel";

/** Legacy wire prefix older servers prepend to MCP prompts on author "owner". */
export const MCP_LABEL_MARKER = " (via MCP): ";

/** Maximum Unicode code points allowed in a legacy MCP label before the marker. */
export const MCP_LABEL_MAX_CHARS = 64;

/** Parses an older server's "<label> (via MCP): <text>" prefix on an owner-authored prompt.
 *  Matches only when the text starts with 1..64 characters without a line break followed by
 *  exact " (via MCP): ", with a non-empty trimmed label. First marker wins; a marker after a
 *  line break is ordinary text. Uses plain string operations (no lookbehind regex). */
export function parseMcpPrefix(text: string): { label: string; text: string } | null {
  const idx = text.indexOf(MCP_LABEL_MARKER);
  if (idx <= 0) return null;
  const rawLabel = text.slice(0, idx);
  for (let i = 0; i < rawLabel.length; i++) {
    const ch = rawLabel.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d || ch === 0x2028 || ch === 0x2029) return null;
  }
  const chars = [...rawLabel].length;
  if (chars < 1 || chars > MCP_LABEL_MAX_CHARS) return null;
  const label = rawLabel.trim();
  if (!label) return null;
  return { label, text: text.slice(idx + MCP_LABEL_MARKER.length) };
}

/** Normalizes one transcript entry where it enters the client:
 *  1. `author === "guest"`: keeps `author_name` (when string) and `author_via` only when `"mcp"`
 *     (unknown values are treated as absent).
 *  2. Otherwise (older servers sending `author === "owner"` or absent): if `text` starts with a
 *     valid legacy MCP label prefix, turns it into a guest entry with `author_via: "mcp"` and
 *     strips the label from `text`. */
export function normalizeTranscriptEntry(entry: Entry): Entry {
  if (entry.kind !== "user") return entry;
  if (entry.author === "guest") {
    const via: "mcp" | undefined = entry.author_via === "mcp" ? "mcp" : undefined;
    const name = typeof entry.author_name === "string" ? entry.author_name : undefined;
    const sameVia = via === undefined ? !("author_via" in entry) || entry.author_via === undefined : entry.author_via === via;
    const sameName = name === undefined ? !("author_name" in entry) || entry.author_name === undefined : entry.author_name === name;
    if (sameVia && sameName) return entry;
    const { author_via: _droppedVia, author_name: _droppedName, ...rest } = entry;
    return {
      ...rest,
      author: "guest",
      ...(name !== undefined ? { author_name: name } : {}),
      ...(via ? { author_via: via } : {}),
    };
  }
  const parsed = typeof entry.text === "string" ? parseMcpPrefix(entry.text) : null;
  if (parsed) {
    return {
      ...entry,
      author: "guest",
      author_name: parsed.label,
      author_via: "mcp",
      text: parsed.text,
    };
  }
  if ("author_via" in entry && entry.author_via !== undefined) {
    const { author_via: _droppedVia, ...rest } = entry;
    return rest as Entry;
  }
  return entry;
}

/** Normalizes every entry in a transcript page at its single entry point. */
export function normalizeTranscriptPage(page: TranscriptPage): TranscriptPage {
  if (!Array.isArray(page.entries) || !page.entries.length) return page;
  let changed = false;
  const entries = page.entries.map(entry => {
    const next = normalizeTranscriptEntry(entry);
    if (next !== entry) changed = true;
    return next;
  });
  return changed ? { ...page, entries } : page;
}

/** Parses raw transcript JSON and normalizes every entry once. */
export function parseTranscriptPage(raw: string): TranscriptPage {
  return normalizeTranscriptPage(JSON.parse(raw) as TranscriptPage);
}

/** Whether a normalized transcript entry is a guest prompt sent through an AI app (MCP). */
export function isMcpGuestEntry(entry: Pick<Entry, "kind" | "author" | "author_via">): boolean {
  return entry.kind === "user" && entry.author === "guest" && entry.author_via === "mcp";
}

export interface McpConnectionName {
  readonly label: string;
  readonly clientName?: string;
}

/** Resolves an AI app's client name for `label` by exact label match: returns the client name
 *  only when the connection list gives exactly one distinct non-empty client name for that label;
 *  otherwise null (unknown or ambiguous -> "via AI app"). */
export function mcpAppNameForLabel(connections: readonly McpConnectionName[], label: string): string | null {
  if (!label) return null;
  let found: string | null = null;
  for (const conn of connections) {
    if (conn.label !== label) continue;
    const client = (conn.clientName ?? "").trim();
    if (!client) continue;
    if (found === null) found = client;
    else if (found !== client) return null;
  }
  return found;
}

/** Builds a label -> clientName map keeping only labels with one distinct non-empty client name. */
export function buildMcpAppNameMap(connections: readonly McpConnectionName[]): Map<string, string> {
  const seen = new Map<string, string | null>();
  for (const conn of connections) {
    if (!conn.label) continue;
    const client = (conn.clientName ?? "").trim();
    if (!client) continue;
    if (!seen.has(conn.label)) seen.set(conn.label, client);
    else if (seen.get(conn.label) !== client) seen.set(conn.label, null);
  }
  const out = new Map<string, string>();
  for (const [label, client] of seen) if (client !== null) out.set(label, client);
  return out;
}

function sameStringMap(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

export interface McpAppNameStoreOptions {
  readonly canFetch: () => boolean;
  readonly fetch: () => Promise<readonly McpConnectionName[]>;
}

/** Lazily loads the owner's MCP connection list (label -> client name) at most once per app run
 *  plus after the Shared list refreshes, only when an MCP guest message is on screen. Lookup is
 *  always synchronous and never fetches; failures are silent and keep showing "via AI app". */
export class McpAppNameStore {
  private byLabel = new Map<string, string>();
  private state: "idle" | "loading" | "loaded" | "failed" = "idle";
  private everRequested = false;
  private staleWhileLoading = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: McpAppNameStoreOptions) {}

  /** Pure synchronous lookup; never starts a network call. */
  lookup(label: string): string | null {
    return label ? this.byLabel.get(label) ?? null : null;
  }

  /** Triggers one background load if not yet loaded (or after a Shared list refresh). Never
   *  blocks or throws; never called inside per-row render loops. */
  ensureLoaded(): void {
    if (this.state !== "idle" || !this.options.canFetch()) return;
    this.everRequested = true;
    this.state = "loading";
    this.staleWhileLoading = false;
    void this.options.fetch().then(
      connections => {
        const next = buildMcpAppNameMap(connections);
        const changed = !sameStringMap(this.byLabel, next);
        this.byLabel = next;
        this.state = this.staleWhileLoading ? "idle" : "loaded";
        this.staleWhileLoading = false;
        if (changed) this.notify();
        else if (this.state === "idle") this.notify();
      },
      () => {
        this.state = this.staleWhileLoading ? "idle" : "failed";
        this.staleWhileLoading = false;
      },
    );
  }

  /** Marks the cached list stale after Settings -> Shared refreshes, only if a chat had asked
   *  for it before, so any visible MCP message reloads the connection list once on its next pass
   *  (and no request runs if none had asked or none is on screen). */
  markRefreshNeeded(): void {
    if (!this.everRequested) return;
    if (this.state === "loading") {
      this.staleWhileLoading = true;
      return;
    }
    this.state = "idle";
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Who sent a prompt shown on the left (null when it is the reader's own prompt on the right). */
export interface PromptSender {
  readonly name: string;
  /** "via HerdrUp", "via <App>", "via AI app", or null for the owner in a guest's view. */
  readonly via: string | null;
  /** First letter for the 30px round face. */
  readonly initial: string;
  /** True when the entry came via MCP and the reader is the owner (eligible for app lookup). */
  readonly isMcp: boolean;
}

/** Decides whether a user prompt sits on the right as the reader's own (returns null) or on the
 *  left with a face and header (returns PromptSender). Keeps the existing guest "me" rule
 *  (`author_name === viewer.me`). */
export function promptSender(
  viewer: Viewer,
  entry: Pick<Entry, "author" | "author_name" | "author_via">,
  lookupApp?: (label: string) => string | null,
): PromptSender | null {
  const isGuest = entry.author === "guest";
  const rawName = typeof entry.author_name === "string" ? entry.author_name : "";
  const isMcp = isGuest && entry.author_via === "mcp";

  if (!viewer.guest) {
    if (!isGuest) return null;
    const name = rawName.trim() || "Guest";
    const app = isMcp && rawName ? (lookupApp?.(rawName) ?? null) : null;
    const via = isMcp ? (app ? `via ${app}` : "via AI app") : "via HerdrUp";
    return { name, via, initial: initial(name), isMcp };
  }

  if (!isGuest) {
    const name = viewer.owner.trim() || "Owner";
    return { name, via: null, initial: initial(name), isMcp: false };
  }
  if (rawName === viewer.me) return null;
  const name = rawName.trim() || "Guest";
  const via = isMcp ? "via AI app" : "via HerdrUp";
  return { name, via, initial: initial(name), isMcp: false };
}

/** Accessible header phrase: "Joe, via Orca, 12:16" (or "Jerry, 12:16" for owner in guest view). */
export function promptHeaderSpoken(sender: Pick<PromptSender, "name" | "via">, time: string): string {
  return [sender.name, sender.via, time].filter(Boolean).join(", ");
}
