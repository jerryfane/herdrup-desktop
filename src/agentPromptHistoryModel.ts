// Per-agent prompt history (ChatView toolbar clock): builds the list of user prompts sent in
// this specific agent's conversation (newest first, with timestamps and reply excerpts) so
// clicking any prompt jumps directly to that transcript row.
import { TURN_START_KINDS, type Entry } from "./interactionModel";
import { shortAge } from "./promptLogModel";

export interface AgentPromptHistoryItem {
 /** Transcript entry id (matches the rendered row's `data-id` in ChatView). */
 id: string;
 /** Timestamp in unix ms (0 when unstamped). */
 tsMs: number;
 /** Single-line trimmed prompt text. */
 text: string;
 /** Single-line trimmed preview of the turn's latest reply, if any. */
 replyExcerpt: string | null;
 /** Guest display name when sent by a guest; null for owner prompts. */
 authorLabel: string | null;
 /** True when herdr marked this turn `origin: "other"` (e.g. gitmoot/automation). */
 automated: boolean;
}

const MAX_EXCERPT_CHARS = 180;

function singleLine(raw?: string | null): string {
 const trimmed = (raw ?? "").trim();
 if (!trimmed) return "";
 return trimmed.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ");
}

function clip(text: string, max = MAX_EXCERPT_CHARS): string {
 return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Extracts all user prompts in one agent's loaded transcript, newest first, paired with the
 *  turn's latest reply excerpt and author metadata. */
export function buildAgentPromptHistory(entries: readonly Entry[]): AgentPromptHistoryItem[] {
 const items: AgentPromptHistoryItem[] = [];
 let current: AgentPromptHistoryItem | null = null;
 for (const entry of entries) {
  if (TURN_START_KINDS.has(entry.kind) || entry.kind === "turn_end") {
   if (entry.kind === "user") {
    const text = singleLine(entry.text);
    const hasFiles = Array.isArray(entry.files) && entry.files.length > 0;
    const display = text || (hasFiles ? "(Attachment)" : "");
    if (!display) {
     current = null;
     continue;
    }
    current = {
     id: entry.id,
     tsMs: entry.ts_ms > 0 ? entry.ts_ms : 0,
     text: clip(display),
     replyExcerpt: null,
     authorLabel: entry.author === "guest" ? (typeof entry.author_name === "string" && entry.author_name.trim() ? entry.author_name.trim() : "Guest") : null,
     automated: entry.origin === "other",
    };
    items.push(current);
   } else {
    current = null;
   }
  } else if (current && entry.kind === "reply") {
   const reply = singleLine(entry.text);
   if (reply) current.replyExcerpt = clip(reply);
  }
 }
 items.reverse();
 return items;
}

/** Concise relative age label (`now`, `5m`, `3h`, `2d`) for a per-agent prompt item. */
export function agentPromptAge(item: Pick<AgentPromptHistoryItem, "tsMs">, now: number): string {
 if (!(item.tsMs > 0)) return "";
 return shortAge({ created_unix_ms: item.tsMs }, now);
}

/** Subtitle line under a per-agent prompt item (guest/automated attribution + reply excerpt). */
export function agentPromptSubtitle(item: Pick<AgentPromptHistoryItem, "authorLabel" | "automated" | "replyExcerpt">): string {
 const prefix = item.authorLabel ?? (item.automated ? "Automated" : "");
 if (item.replyExcerpt) return prefix ? `${prefix}: ${item.replyExcerpt}` : item.replyExcerpt;
 return prefix;
}
