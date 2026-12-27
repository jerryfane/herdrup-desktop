import { describe, expect, test } from "bun:test";
import {
  decodeAgentHibernation,
  decodeHibernationEvent,
  formatSleepingSince,
  initialHibernationState,
  isTranscriptUnsupportedError,
  reduceHibernation,
  sleepingBanner,
  sleepingStatusLabel,
} from "../src/hibernation";
import { buildBoard, type AgentInfo } from "../src/web/board";
import type { Row } from "../src/mygo";

describe("hibernation decoding", () => {
  test("decodes AgentInfo hibernation fields and omits when absent or false", () => {
    expect(decodeAgentHibernation(null)).toEqual({ hibernated: false });
    expect(decodeAgentHibernation({})).toEqual({ hibernated: false });
    expect(decodeAgentHibernation({ hibernated: false, hibernated_since_unix_ms: 1700000000000 })).toEqual({ hibernated: false });
    expect(decodeAgentHibernation({ hibernated: true })).toEqual({ hibernated: true });
    expect(decodeAgentHibernation({ hibernated: true, hibernated_since_unix_ms: 1700000000000 })).toEqual({
      hibernated: true,
      hibernatedSinceUnixMs: 1700000000000,
    });
    expect(decodeAgentHibernation({ hibernated: true, hibernated_since_unix_ms: 0 })).toEqual({ hibernated: true });
  });

  test("decodes pane.hibernated, pane.woke, pane.wake_failed and pane.updated events", () => {
    expect(
      decodeHibernationEvent("pane.hibernated", {
        pane_id: "w1:p1",
        workspace_id: "w1",
        agent: "omp",
        hibernated_since_unix_ms: 1766060100000,
      }),
    ).toEqual({
      kind: "hibernated",
      paneID: "w1:p1",
      workspaceID: "w1",
      agent: "omp",
      sinceUnixMs: 1766060100000,
    });

    expect(decodeHibernationEvent("pane_woke", { pane_id: "w1:p1", workspace_id: "w1" })).toEqual({
      kind: "woke",
      paneID: "w1:p1",
      workspaceID: "w1",
    });

    expect(
      decodeHibernationEvent("pane.wake_failed", {
        pane_id: "w1:p1",
        workspace_id: "w1",
        agent: "omp",
        error: "resume timed out",
        attempts: 3,
      }),
    ).toEqual({
      kind: "wake_failed",
      paneID: "w1:p1",
      workspaceID: "w1",
      agent: "omp",
      error: "resume timed out",
      attempts: 3,
    });

    expect(
      decodeHibernationEvent("pane.updated", {
        pane_id: "w1:p1",
        hibernated: true,
        hibernated_since_unix_ms: 1766060100000,
      }),
    ).toEqual({
      kind: "updated",
      paneID: "w1:p1",
      hibernated: true,
      sinceUnixMs: 1766060100000,
    });

    expect(decodeHibernationEvent("pane.updated", { pane_id: "w1:p1", hibernated: false })).toEqual({
      kind: "updated",
      paneID: "w1:p1",
      hibernated: false,
    });

    // Unrelated pane.updated without hibernation keys is ignored.
    expect(decodeHibernationEvent("pane.updated", { pane_id: "w1:p1", agent_status: "idle" })).toBeNull();
    expect(decodeHibernationEvent("pane.hibernated", {})).toBeNull();
    expect(decodeHibernationEvent("pane.created", { pane_id: "w1:p1" })).toBeNull();
  });
});

describe("hibernation state transitions", () => {
  const since = Date.UTC(2026, 11, 18, 14, 15, 0);

  test("sleeping -> waking -> awake", () => {
    let state = initialHibernationState(true, since);
    expect(state).toEqual({ phase: "sleeping", sinceUnixMs: since });

    state = reduceHibernation(state, { type: "wake_start" });
    expect(state).toEqual({ phase: "waking", sinceUnixMs: since });

    // Intermediate poll still reporting hibernated:true keeps waking state.
    state = reduceHibernation(state, { type: "sync", hibernated: true, sinceUnixMs: since });
    expect(state).toEqual({ phase: "waking", sinceUnixMs: since });

    // pane.woke or board sync with hibernated:false transitions to awake.
    state = reduceHibernation(state, { type: "woke" });
    expect(state).toEqual({ phase: "awake" });
  });

  test("sleeping -> waking -> wake_failed -> retry -> awake", () => {
    let state = initialHibernationState(true, since);
    state = reduceHibernation(state, { type: "wake_start" });
    state = reduceHibernation(state, { type: "wake_failed", error: "process exited", attempts: 2 });
    expect(state).toEqual({ phase: "wake_failed", sinceUnixMs: since, error: "process exited", attempts: 2 });

    // Retry starts waking again and clears error.
    state = reduceHibernation(state, { type: "wake_start" });
    expect(state).toEqual({ phase: "waking", sinceUnixMs: since });

    // Sync with hibernated:false finishes wake.
    state = reduceHibernation(state, { type: "sync", hibernated: false });
    expect(state).toEqual({ phase: "awake" });
  });

  test("board sync carrying wakeError transitions waking to wake_failed", () => {
    let state = reduceHibernation(initialHibernationState(true, since), { type: "wake_start" });
    state = reduceHibernation(state, { type: "sync", hibernated: true, sinceUnixMs: since, wakeError: "disk full" });
    expect(state).toMatchObject({ phase: "wake_failed", sinceUnixMs: since, error: "disk full" });
  });

  // #1189: the board repeats the last failure until the agent runs again.
  test("a retry is not ended by the failure it retries, but by a new one", () => {
    const failed = { type: "sync", hibernated: true, sinceUnixMs: since, wakeError: "disk full" } as const;
    for (const before of [initialHibernationState(true, since, "disk full"), reduceHibernation(initialHibernationState(true, since), failed)]) {
      // The wake call's own refusal words the failure differently from the board.
      const refused = reduceHibernation(before, { type: "wake_failed", error: "herdr: pane_wake_failed: disk full" });
      let state = reduceHibernation(refused, { type: "wake_start" });
      state = reduceHibernation(state, failed);
      expect(state.phase).toBe("waking");
      expect(state.error).toBeUndefined();
      expect(reduceHibernation(state, { ...failed, wakeError: "resume timed out" })).toMatchObject({ phase: "wake_failed", error: "resume timed out" });
      expect(reduceHibernation(state, { type: "wake_failed", error: "disk full" })).toMatchObject({ phase: "wake_failed", error: "disk full" });
      // Once the board dropped it, the same text is a new failure.
      state = reduceHibernation(state, { type: "sync", hibernated: true, sinceUnixMs: since });
      expect(reduceHibernation(state, failed)).toMatchObject({ phase: "wake_failed", error: "disk full" });
    }
  });
});

describe("sleeping labels and ChatView banner", () => {
  const now = new Date(2026, 11, 19, 10, 0, 0);
  const todayEarlier = new Date(2026, 11, 19, 8, 30, 0).getTime();
  const yesterday = new Date(2026, 11, 18, 15, 15, 0).getTime();

  test("formats sleeping since timestamps like app chatDayLabel", () => {
    const todayStr = formatSleepingSince(todayEarlier, now, "en-US");
    expect(todayStr).toBe("8:30 AM");

    const yestStr = formatSleepingSince(yesterday, now, "en-US");
    expect(yestStr).toBe("Yesterday, 3:15 PM");

    expect(formatSleepingSince(undefined, now, "en-US")).toBeNull();
  });

  test("builds list/header status labels and inline ChatView banners", () => {
    const sleeping = initialHibernationState(true, yesterday);
    expect(sleepingStatusLabel(sleeping, now, "en-US")).toBe("Sleeping · since Yesterday, 3:15 PM");
    expect(sleepingBanner(sleeping, now, "en-US")).toEqual({
      text: "Sleeping since Yesterday, 3:15 PM. Sending a message wakes it.",
      actionLabel: "Wake",
    });

    const sleepingNoTime = initialHibernationState(true);
    expect(sleepingStatusLabel(sleepingNoTime, now, "en-US")).toBe("Sleeping");
    expect(sleepingBanner(sleepingNoTime, now, "en-US")).toEqual({
      text: "Sleeping. Sending a message wakes it.",
      actionLabel: "Wake",
    });

    const waking = reduceHibernation(sleeping, { type: "wake_start" });
    expect(sleepingStatusLabel(waking, now, "en-US")).toBe("Waking…");
    expect(sleepingBanner(waking, now, "en-US")).toEqual({ text: "Waking…", busy: true });

    const failed = reduceHibernation(waking, { type: "wake_failed", error: "resume timed out" });
    expect(sleepingStatusLabel(failed, now, "en-US")).toBe("Wake failed");
    expect(sleepingBanner(failed, now, "en-US")).toEqual({
      text: "Wake failed: resume timed out",
      actionLabel: "Retry",
    });

    expect(sleepingStatusLabel({ phase: "awake" }, now, "en-US")).toBeNull();
    expect(sleepingBanner({ phase: "awake" }, now, "en-US")).toBeNull();
  });

  test("recognizes transcript_unsupported errors for clean degradation", () => {
    expect(isTranscriptUnsupportedError("transcript_unsupported: pane is hibernated")).toBe(true);
    expect(isTranscriptUnsupportedError("Transcript unsupported")).toBe(true);
    expect(isTranscriptUnsupportedError("network timeout")).toBe(false);
  });
});

describe("web board and list row markers", () => {
  test("buildBoard populates row.hibernated and row.hibernatedSinceUnixMs without changing awake rows", () => {
    const since = new Date(2026, 11, 18, 15, 15, 0).getTime();
    const agents: AgentInfo[] = [
      {
        pane_id: "w1:p1",
        name: "tpow-gpu",
        agent: "omp",
        agent_status: "idle",
        status_since_unix_ms: since,
        hibernated: true,
        hibernated_since_unix_ms: since,
      },
      {
        pane_id: "w1:p2",
        name: "active-idle",
        agent: "omp",
        agent_status: "idle",
        status_since_unix_ms: since,
      },
    ];
    const board = buildBoard(agents);
    const rows = board.sections[0]!.rows;
    const sleepingRow = rows.find((r) => r.id === "w1:p1")!;
    const awakeRow = rows.find((r) => r.id === "w1:p2")!;

    expect(sleepingRow.hibernated).toBe(true);
    expect(sleepingRow.hibernatedSinceUnixMs).toBe(since);
    expect(awakeRow.hibernated).toBeUndefined();
    expect("hibernated" in awakeRow).toBe(false);
    expect("hibernatedSinceUnixMs" in awakeRow).toBe(false);
  });

  test("rowMarkers renders the sleeping moon icon, a failed wake keeps its pill, and rowAge counts sleep", async () => {
    const prevDoc = globalThis.document;
    const makeEl = (tag: string) => {
      const children: unknown[] = [];
      const attrs = new Map<string, string>();
      return {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        title: "",
        hidden: false,
        type: "",
        style: { setProperty() {} },
        dataset: {} as Record<string, string>,
        children,
        setAttribute(k: string, v: string) { attrs.set(k, v); },
        getAttribute(k: string) { return attrs.get(k) ?? null; },
        append(...nodes: unknown[]) { children.push(...nodes); },
        replaceChildren(...nodes: unknown[]) { children.splice(0, children.length, ...nodes); },
        cloneNode() { return makeEl(tag); },
      };
    };
    (globalThis as unknown as { document: { createElement: typeof makeEl } }).document = { createElement: makeEl };
    const g = globalThis as unknown as { devicePixelRatio?: number };
    const prevRatio = g.devicePixelRatio;
    g.devicePixelRatio = 2;
    try {
      const { rowAge, rowMarkers } = await import("../src/sessions");
      const now = new Date(2026, 11, 19, 10, 0, 0).getTime();
      const since = new Date(2026, 11, 18, 15, 15, 0).getTime();
      const sleepingRow: Row = {
        id: "w1:p1",
        title: "tpow-gpu",
        agent: "omp",
        status: "idle",
        badge: "none",
        preview: "tpow",
        initial: "T",
        tint: 0,
        match: ["tpow-gpu"],
        name: "tpow-gpu",
        starred: false,
        avatar: { kind: "initial" },
        statusSinceUnixMs: since,
        hibernated: true,
        hibernatedSinceUnixMs: since,
      };
      const markers = rowMarkers(sleepingRow, now) as unknown as Array<ReturnType<typeof makeEl>>;
      expect(markers).toHaveLength(1);
      expect(markers[0]!.className).toBe("sleeping-icon");
      expect(markers[0]!.dataset.testid).toBe("agent-row-sleeping-marker");
      expect(markers[0]!.textContent).toBe("");
      expect(markers[0]!.title).toContain("Sleeping · since");
      expect(markers[0]!.getAttribute("aria-label")).toBe(markers[0]!.title);

      // A failed wake still says so in words.
      const failed = rowMarkers({ ...sleepingRow, wakeError: "resume plan missing" }, now) as unknown as Array<ReturnType<typeof makeEl>>;
      expect(failed).toHaveLength(1);
      expect(failed[0]!.className).toContain("marker wake-failed");
      expect(failed[0]!.textContent).toBe("Wake failed");
      expect(failed[0]!.title).toBe("Wake failed: resume plan missing");

      // Next to the icon, the age is how long it has slept.
      const sleptFor = { ...sleepingRow, statusSinceUnixMs: since - 3 * 24 * 3600_000 };
      expect((rowAge(sleptFor, now) as unknown as ReturnType<typeof makeEl>).textContent).toBe("18h");

      // Awake idle row still shows age and no sleeping marker.
      const awakeRow: Row = { ...sleepingRow, hibernated: undefined, hibernatedSinceUnixMs: undefined };
      expect(rowMarkers(awakeRow, now)).toHaveLength(0);
      const ageEl = rowAge(awakeRow, now) as unknown as ReturnType<typeof makeEl>;
      expect(ageEl).not.toBeNull();
      expect(ageEl.textContent).toBe("18h");
      // The icon draws through a short promise chain; let it settle while the stub document is
      // still in place.
      for (let i = 0; i < 8; i++) await Promise.resolve();
    } finally {
      (globalThis as unknown as { document: typeof prevDoc }).document = prevDoc;
      if (prevRatio === undefined) delete g.devicePixelRatio;
      else g.devicePixelRatio = prevRatio;
    }
  });
});
