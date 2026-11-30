// Chat's up arrow above jump-to-latest (turn-origin contract, owner 2026-11-06): it jumps to the
// owner's previous message, one further up per tap, never to a guest's prompt or one herdr marks
// as not the owner's own request (origin "other": gitmoot, a script, another agent). A host
// without turn origins marks nothing, so the arrow then stops at every owner-authored prompt.
// Prompt history's Open (promptLog.ts) jumps to one logged prompt the same way (promptSpot).
import type { PromptLogListEntry } from "./mygo";
import type { Entry } from "./interactionModel";

/** A prompt the owner sent: a user turn that is neither a guest's nor marked `origin: "other"`. */
export function isMine(entry: Entry): boolean {
  return entry.kind === "user" && entry.author !== "guest" && entry.origin !== "other";
}

/** The owner's prompt closest above the view's top edge: the last of `rows` (in transcript
 *  order, each with its top in scroll coordinates) that starts above `viewTop`. A prompt the
 *  previous tap left at the top of the view, or below it, is not above it. */
export function previousMine(rows: { id: string; top: number }[], viewTop: number): string | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.top < viewTop - 1) return rows[i]!.id;
  return null;
}

/** How far a transcript prompt's stamp may lie before its log entry's creation (herdr logs a
 *  terminal prompt once it detects it; prompt_log.rs TERMINAL_TEXT_MATCH_WINDOW_MS), and, for a
 *  logged prompt without text, after it. */
export const PROMPT_STAMP_SLOP_MS = 60_000;

/** Where a logged prompt is in the chat's loaded transcript: older pages to load first, the
 *  loaded entries not reaching back to where its stamp may lie ("older"); its user entry
 *  ("found"); not yet in it, the loaded tail ending before the prompt was sent ("newer": a read
 *  may bring it); else nowhere ("none"). */
export type PromptSpot = { kind: "found"; id: string } | { kind: "newer" } | { kind: "older" } | { kind: "none" };
/** What Open on a prompt history row hands the agent's page to find it by. */
export type LoggedPrompt = Pick<PromptLogListEntry, "text" | "text_truncated" | "created_unix_ms">;

/** The transcript user entry a prompt history entry logged. The transcript carries no prompt log
 *  id, so it goes by text: the same text once whitespace runs are collapsed, or text that starts
 *  with the logged text when herdr truncated it (4 KiB). Of those, the first stamped at or after
 *  the entry's creation (less PROMPT_STAMP_SLOP_MS): a prompt sent while the agent worked lands
 *  when the agent takes it, and an older prompt with the same words is another. So it is chosen
 *  only once the loaded entries reach back that far (or nothing older is left): a later prompt
 *  with the same words is not it either. A logged prompt with no text yet (a terminal prompt
 *  herdr has not resolved) is the user entry stamped nearest its creation, within
 *  PROMPT_STAMP_SLOP_MS either way. Unstamped entries (ts_ms 0) are never it. */
export function promptSpot(entries: readonly Entry[], prompt: LoggedPrompt, hasOlder: boolean): PromptSpot {
  const created = prompt.created_unix_ms, text = (prompt.text ?? "").replace(/\s+/g, " ").trim();
  let best: Entry | null = null, oldest = Infinity, newest = -Infinity;
  for (const entry of entries) {
    if (entry.ts_ms <= 0) continue;
    oldest = Math.min(oldest, entry.ts_ms); newest = Math.max(newest, entry.ts_ms);
    if (entry.kind !== "user" || entry.ts_ms < created - PROMPT_STAMP_SLOP_MS) continue;
    if (text) {
      const said = (entry.text ?? "").replace(/\s+/g, " ").trim();
      if (!(prompt.text_truncated ? said.startsWith(text) : said === text)) continue;
      if (!best || entry.ts_ms < best.ts_ms) best = entry;
    } else {
      const off = Math.abs(entry.ts_ms - created);
      if (off <= PROMPT_STAMP_SLOP_MS && (!best || off < Math.abs(best.ts_ms - created))) best = entry;
    }
  }
  if (hasOlder && oldest > created - PROMPT_STAMP_SLOP_MS) return { kind: "older" };
  if (best) return { kind: "found", id: best.id };
  if (newest < created) return { kind: "newer" };
  return { kind: "none" };
}
