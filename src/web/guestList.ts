// Revision-aware guest agent.list helper shared by Desk live listing (desk.ts) and multi-grant
// Guest Gram sibling discovery (gram.ts). Owns target matching, bounded overtaken-revision
// retries, and the single fresh-admission confirmation on non-empty target mismatch; callers own
// publication and UI/menu interpretation.

export interface GuestListRow {
 terminal_id?: string | null;
 pane_id?: string | null;
 name?: string | null;
}

export interface ConfirmGuestListOptions<T extends GuestListRow, L> {
 /** Performs one agent.list call, reporting the answering session's agentRev via onRev. */
 fetch: (onRev: (rev: number) => void, freshSession: boolean) => Promise<L>;
 /** Extracts the agent rows from the raw agent.list result. */
 rows: (list: L) => readonly T[];
 /** Current grant agent revision (transport.agentRev / link.agentRev ?? 1). */
 currentRev: () => number;
 /** Current grant target (access.agentTarget). */
 target: () => string;
 /** Optional liveness check to abort early when the caller/entry was cancelled or replaced. */
 alive?: () => boolean;
 /** Allow legacy first-row fallback strictly when NO row carries terminal_id or pane_id. */
 allowLegacyFirstRow?: boolean;
}

export type ConfirmedGuestList<T extends GuestListRow, L> =
 | { status: "aborted" }
 | { status: "overtaken"; list: L; rev: number }
 | { status: "ok"; list: L; rows: readonly T[]; matched: T | null; matchedIndex: number; rev: number };

const MAX_OVERTAKEN_RETRIES = 3;

export async function confirmGuestList<T extends GuestListRow, L>(
 opts: ConfirmGuestListOptions<T, L>,
): Promise<ConfirmedGuestList<T, L>> {
 let overtakenRetries = 0;
 let confirmedFresh = false;
 let forceFresh = false;
 for (;;) {
  if (opts.alive && !opts.alive()) return { status: "aborted" };
  let callRev = opts.currentRev();
  const useFresh = forceFresh;
  forceFresh = false;
  const list = await opts.fetch(rev => { callRev = rev; }, useFresh);
  if (opts.alive && !opts.alive()) return { status: "aborted" };
  const currentRev = opts.currentRev();
  if (callRev === 0 || callRev !== currentRev) {
   if (overtakenRetries < MAX_OVERTAKEN_RETRIES) {
    overtakenRetries++;
    continue;
   }
   return { status: "overtaken", list, rev: callRev };
  }
  const rows = opts.rows(list);
  const target = opts.target();
  const hasIdentifiers = rows.some(r => Boolean(r.terminal_id || r.pane_id));
  let matchedIndex = target !== ""
   ? rows.findIndex(r => r.terminal_id === target || r.pane_id === target)
   : -1;
  // Reserve first-row fallback strictly for legacy replies where rows carry NO identifiers.
  // When rows carry conflicting identifiers and none matches target, keep matchedIndex = -1
  // so callers fall back to the hello access.agentName instead of caching a conflicting name.
  if (matchedIndex < 0 && opts.allowLegacyFirstRow && rows.length > 0 && !hasIdentifiers) {
   matchedIndex = 0;
  }
  if (matchedIndex < 0 && rows.length > 0 && target !== "" && !confirmedFresh) {
   confirmedFresh = true;
   forceFresh = true;
   continue;
  }
  return {
   status: "ok",
   list,
   rows,
   matched: matchedIndex >= 0 ? rows[matchedIndex]! : null,
   matchedIndex,
   rev: callRev,
  };
 }
}
