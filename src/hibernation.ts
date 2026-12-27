// Pure hibernation ("sleeping") state, decoders, transitions and copy for agents
// (capabilities.pane_hibernation). Kept DOM-free so bun tests them directly.

import { chatDayLabel } from "./interactionModel";

export type HibernationPhase = "awake" | "sleeping" | "waking" | "wake_failed";

export interface HibernationState {
  phase: HibernationPhase;
  sinceUnixMs?: number;
  error?: string;
  attempts?: number;
  /** The board's wakeError as last synced. The board keeps it until the agent runs again, so a
   *  wake started after it isn't ended by that old failure. */
  seenError?: string;
}

export interface DecodedAgentHibernation {
  hibernated: boolean;
  hibernatedSinceUnixMs?: number;
}

export type HibernationEvent =
  | { kind: "hibernated"; paneID: string; workspaceID?: string; agent?: string; sinceUnixMs?: number }
  | { kind: "woke"; paneID: string; workspaceID?: string; agent?: string }
  | { kind: "wake_failed"; paneID: string; workspaceID?: string; agent?: string; error: string; attempts?: number }
  | { kind: "updated"; paneID: string; hibernated: boolean; sinceUnixMs?: number };

export type HibernationAction =
  | { type: "sync"; hibernated: boolean; sinceUnixMs?: number; wakeError?: string }
  | { type: "wake_start" }
  | { type: "wake_failed"; error: string; attempts?: number }
  | { type: "woke" }
  | { type: "hibernated"; sinceUnixMs?: number };

export interface SleepingBanner {
  text: string;
  actionLabel?: "Wake" | "Retry";
  busy?: boolean;
}

function validUnixMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Decodes optional hibernation fields from AgentInfo / PaneInfo JSON. */
export function decodeAgentHibernation(raw: unknown): DecodedAgentHibernation {
  if (typeof raw !== "object" || raw === null) return { hibernated: false };
  const obj = raw as Record<string, unknown>;
  if (obj.hibernated !== true) return { hibernated: false };
  const since = validUnixMs(obj.hibernated_since_unix_ms);
  return since !== undefined ? { hibernated: true, hibernatedSinceUnixMs: since } : { hibernated: true };
}

/** Decodes pane.hibernated, pane.woke, pane.wake_failed and pane.updated events
 *  (accepting both dotted and underscored spellings). Returns null for other events
 *  or payloads missing a pane_id. */
export function decodeHibernationEvent(event: string, data: unknown): HibernationEvent | null {
  if (typeof data !== "object" || data === null) return null;
  const obj = data as Record<string, unknown>;
  const paneID = typeof obj.pane_id === "string" ? obj.pane_id : "";
  if (paneID === "") return null;
  const workspaceID = typeof obj.workspace_id === "string" && obj.workspace_id !== "" ? obj.workspace_id : undefined;
  const agent = typeof obj.agent === "string" && obj.agent !== "" ? obj.agent : undefined;
  switch (event.replaceAll(".", "_")) {
    case "pane_hibernated": {
      const sinceUnixMs = validUnixMs(obj.hibernated_since_unix_ms);
      return {
        kind: "hibernated",
        paneID,
        ...(workspaceID !== undefined ? { workspaceID } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(sinceUnixMs !== undefined ? { sinceUnixMs } : {}),
      };
    }
    case "pane_woke":
      return {
        kind: "woke",
        paneID,
        ...(workspaceID !== undefined ? { workspaceID } : {}),
        ...(agent !== undefined ? { agent } : {}),
      };
    case "pane_wake_failed": {
      const error = typeof obj.error === "string" && obj.error.trim() !== "" ? obj.error.trim() : "Wake failed";
      const attempts = typeof obj.attempts === "number" && Number.isFinite(obj.attempts) && obj.attempts >= 0 ? obj.attempts : undefined;
      return {
        kind: "wake_failed",
        paneID,
        ...(workspaceID !== undefined ? { workspaceID } : {}),
        ...(agent !== undefined ? { agent } : {}),
        error,
        ...(attempts !== undefined ? { attempts } : {}),
      };
    }
    case "pane_updated": {
      if (!("hibernated" in obj) && !("hibernated_since_unix_ms" in obj)) return null;
      const decoded = decodeAgentHibernation(obj);
      return {
        kind: "updated",
        paneID,
        hibernated: decoded.hibernated,
        ...(decoded.hibernatedSinceUnixMs !== undefined ? { sinceUnixMs: decoded.hibernatedSinceUnixMs } : {}),
      };
    }
    default:
      return null;
  }
}

/** Initial HibernationState from a row or AgentView snapshot. */
export function initialHibernationState(hibernated?: boolean, sinceUnixMs?: number, wakeError?: string): HibernationState {
  if (!hibernated) return { phase: "awake" };
  const since = validUnixMs(sinceUnixMs);
  const err = typeof wakeError === "string" && wakeError.trim() !== "" ? wakeError.trim() : undefined;
  if (err) return { phase: "wake_failed", ...(since !== undefined ? { sinceUnixMs: since } : {}), error: err, seenError: err };
  return { phase: "sleeping", ...(since !== undefined ? { sinceUnixMs: since } : {}) };
}

/** Pure state transitions: sleeping -> waking -> awake / wake_failed. */
export function reduceHibernation(state: HibernationState, action: HibernationAction): HibernationState {
  switch (action.type) {
    case "sync": {
      if (!action.hibernated) return { phase: "awake" };
      const since = validUnixMs(action.sinceUnixMs) ?? state.sinceUnixMs;
      const err = typeof action.wakeError === "string" && action.wakeError.trim() !== "" ? action.wakeError.trim() : undefined;
      if (state.phase === "waking" && (!err || err === state.seenError)) {
        return { phase: "waking", ...(since !== undefined ? { sinceUnixMs: since } : {}), ...(err ? { seenError: err } : {}) };
      }
      if (err) {
        return { phase: "wake_failed", ...(since !== undefined ? { sinceUnixMs: since } : {}), error: err, seenError: err };
      }
      if (state.phase === "wake_failed") {
        return {
          phase: "wake_failed",
          ...(since !== undefined ? { sinceUnixMs: since } : {}),
          ...(state.error ? { error: state.error } : {}),
          ...(state.attempts !== undefined ? { attempts: state.attempts } : {}),
        };
      }
      return { phase: "sleeping", ...(since !== undefined ? { sinceUnixMs: since } : {}) };
    }
    case "wake_start": {
      if (state.phase === "awake") return state;
      return {
        phase: "waking",
        ...(state.sinceUnixMs !== undefined ? { sinceUnixMs: state.sinceUnixMs } : {}),
        ...(state.seenError ? { seenError: state.seenError } : {}),
      };
    }
    case "wake_failed": {
      const error = action.error.trim() || "Wake failed";
      return {
        phase: "wake_failed",
        ...(state.sinceUnixMs !== undefined ? { sinceUnixMs: state.sinceUnixMs } : {}),
        error,
        ...(action.attempts !== undefined ? { attempts: action.attempts } : {}),
        ...(state.seenError ? { seenError: state.seenError } : {}),
      };
    }
    case "woke":
      return { phase: "awake" };
    case "hibernated": {
      const since = validUnixMs(action.sinceUnixMs);
      return { phase: "sleeping", ...(since !== undefined ? { sinceUnixMs: since } : {}) };
    }
  }
}

/** Formats hibernated_since_unix_ms using the app's chatDayLabel rules:
 *  time alone when today ("3:15 PM"), else "<Day>, <Time>" ("Yesterday, 3:15 PM", "Dec 18, 3:15 PM"). */
export function formatSleepingSince(sinceUnixMs: number | undefined, now: Date, locale?: string): string | null {
  const since = validUnixMs(sinceUnixMs);
  if (since === undefined) return null;
  const { day, time } = chatDayLabel(since, now, locale);
  return day === "Today" ? time : `${day}, ${time}`;
}

/** Compact label for the agents list row pill, guest row meta, and ChatView header:
 *  "Sleeping · since <time>" (or "Sleeping" when time is absent), "Waking…", "Wake failed". */
export function sleepingStatusLabel(state: HibernationState, now: Date, locale?: string): string | null {
  switch (state.phase) {
    case "awake":
      return null;
    case "waking":
      return "Waking…";
    case "wake_failed":
      return "Wake failed";
    case "sleeping": {
      const since = formatSleepingSince(state.sinceUnixMs, now, locale);
      return since ? `Sleeping · since ${since}` : "Sleeping";
    }
  }
}

/** Inline ChatView note and action button copy for a sleeping / waking / failed agent. */
export function sleepingBanner(state: HibernationState, now: Date, locale?: string): SleepingBanner | null {
  switch (state.phase) {
    case "awake":
      return null;
    case "waking":
      return { text: "Waking…", busy: true };
    case "wake_failed": {
      const detail = state.error?.trim();
      return {
        text: detail ? `Wake failed: ${detail}` : "Wake failed.",
        actionLabel: "Retry",
      };
    }
    case "sleeping": {
      const since = formatSleepingSince(state.sinceUnixMs, now, locale);
      return {
        text: since
          ? `Sleeping since ${since}. Sending a message wakes it.`
          : "Sleeping. Sending a message wakes it.",
        actionLabel: "Wake",
      };
    }
  }
}

/** True when herdr gave up waiting for a wake that is still running. */
export function isPaneWakingError(message: string): boolean {
  return message.includes("pane_waking");
}

/** True when a transcript RPC failure is the older-server refusal for a sleeping pane. */
export function isTranscriptUnsupportedError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("transcript_unsupported") || lower.includes("transcript unsupported");
}
