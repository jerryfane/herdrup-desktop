import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
 cachedGitmootMessage,
 forgetGitmootMessages,
 formatGitmootMessageTime,
 gitmootErrorReason,
 loadGitmootMessage,
 openGitmootNoteSheet,
 parseGitmootNote,
} from "../src/gitmootNote";
import { chatDayLabel, type Entry } from "../src/interactionModel";
import type { GitmootMessage } from "../src/mygo";
import { FakeDocument } from "./fakeDom";

test("two notes naming one message share its read; a failed read is asked again (#1684)", async () => {
 let reads = 0, fail = true;
 const fetch = async (id: string) => { reads++; await Promise.resolve(); if (fail) throw new Error("offline"); return { id, message: "whole" } as GitmootMessage; };
 const both = () => Promise.allSettled([loadGitmootMessage("a", "7", fetch), loadGitmootMessage("a", "7", fetch)]);
 expect((await both()).map(r => r.status)).toEqual(["rejected", "rejected"]);
 expect(reads).toBe(1);
 fail = false;
 expect((await both()).map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
 expect([reads, cachedGitmootMessage("a", "7")?.message]).toEqual([2, "whole"]);
 forgetGitmootMessages();
});

const MULTI_BODY = [
 "gitmoot reply event for org-reply:herdr-app: New inbox activity; gitmoot message inbox. 3 messages: 702409, 702411, 702424.",
 "message 702409 [message] thread 701636 from fleetup; gitmoot message show 702409: FLEETUP: Both are rolled to 0.9.5-preview",
 "message 702411 [message] thread 702411 from herdrup-ci; gitmoot message show 702411: herdrup-ci: profiled iphone-app (~31 min)",
 "",
 "Message IDs: 702409, 702411, 702424. Read with `gitmoot message show 702409`, `gitmoot message show 702411`, `gitmoot message show 702424`.",
].join("\n");

const SINGLE_BODY = [
 "gitmoot reply event for org-reply:herdr-app: New inbox activity; message 702438 [message] thread 702411 from herdrup-ci; gitmoot message show 702438: herdrup-ci: design draft at /tmp/draft.md",
 "",
 "Message ID: 702438.",
].join("\n");

describe("parseGitmootNote", () => {
 test("the note's sender names its only message where the message itself does not, never one of several", () => {
  const one = "message 5 [message] thread 5; gitmoot message show 5: Built.";
  expect(parseGitmootNote({ title: "Gitmoot", from: "ci", body: one }).messages.map(m => m.from)).toEqual(["ci"]);
  expect(parseGitmootNote({ title: "Gitmoot", from: "ci", body: `${one} message 6 [message] from isim: Seen.` }).messages.map(m => m.from)).toEqual([undefined, "isim"]);
 });
 test("parses real multi-message wake body with org-reply recipient and trailing IDs", () => {
  const parsed = parseGitmootNote({
   title: "Gitmoot wake",
   body: MULTI_BODY,
   message_ids: ["702409", "702411", "702424"],
  });
  expect(parsed.parsed).toBe(true);
  expect(parsed.to).toBe("herdr-app");
  expect(parsed.messages).toEqual([
   {
    id: "702409",
    kind: "message",
    thread: "701636",
    from: "fleetup",
    excerpt: "FLEETUP: Both are rolled to 0.9.5-preview",
   },
   {
    id: "702411",
    kind: "message",
    thread: "702411",
    from: "herdrup-ci",
    excerpt: "herdrup-ci: profiled iphone-app (~31 min)",
   },
   {
    id: "702424",
    kind: "message",
    excerpt: "",
   },
  ]);
  expect(parsed.senders).toBe("fleetup, herdrup-ci");
  expect(parsed.kind).toBe("message");
  expect(parsed.excerpt).toBe("herdrup-ci: profiled iphone-app (~31 min)");
 });

 test("parses real single-message wake body without message_ids field (older server)", () => {
  const parsed = parseGitmootNote({
   body: SINGLE_BODY,
  });
  expect(parsed.parsed).toBe(true);
  expect(parsed.to).toBe("herdr-app");
  expect(parsed.messages).toEqual([
   {
    id: "702438",
    kind: "message",
    thread: "702411",
    from: "herdrup-ci",
    excerpt: "herdrup-ci: design draft at /tmp/draft.md",
   },
  ]);
  expect(parsed.senders).toBe("herdrup-ci");
  expect(parsed.excerpt).toBe("herdrup-ci: design draft at /tmp/draft.md");
 });

 test("extracts recipient from awaited fact for <role>", () => {
  const parsed = parseGitmootNote({
   body: "awaited fact for desk-worker: message 702500 [reply] thread 702400 from jarvis; gitmoot message show 702500: JARVIS: ship it",
  });
  expect(parsed.to).toBe("desk-worker");
  expect(parsed.messages[0]).toEqual({
   id: "702500",
   kind: "reply",
   thread: "702400",
   from: "jarvis",
   excerpt: "JARVIS: ship it",
  });
 });

 test("falls back to note title/from/body when nothing parses", () => {
  const parsed = parseGitmootNote({
   title: "Custom wake notice",
   from: "jarvis",
   body: "Plain text body without structured ids",
  });
  expect(parsed.parsed).toBe(false);
  expect(parsed.to).toBeUndefined();
  expect(parsed.messages).toEqual([]);
  expect(parsed.senders).toBe("jarvis");
  expect(parsed.excerpt).toBe("Custom wake notice");
 });
});

describe("formatGitmootMessageTime", () => {
 const now = new Date(2026, 11, 21, 12, 0, 0);
 const toIso = (d: Date) => d.toISOString().replace(".000Z", "Z");
 const toSqliteUtc = (d: Date) => toIso(d).replace("T", " ").replace("Z", "");

 test("formats today as time only and other days as day + time with full timestamp tooltip", () => {
  const today = new Date(2026, 11, 21, 9, 24, 15);
  const todayIso = toIso(today);
  expect(formatGitmootMessageTime(todayIso, undefined, now, "en-GB")).toEqual({
   label: "9:24",
   title: todayIso,
  });
  expect(formatGitmootMessageTime(todayIso, undefined, now, "en-US")).toEqual({
   label: "9:24 AM",
   title: todayIso,
  });

  const yesterday = new Date(2026, 11, 20, 14, 33, 11);
  const yesterdaySqlite = toSqliteUtc(yesterday);
  expect(formatGitmootMessageTime(yesterdaySqlite, undefined, now, "en-GB")).toEqual({
   label: "Yesterday, 14:33",
   title: yesterdaySqlite,
  });

  const earlierThisYear = new Date(2026, 11, 10, 8, 5, 0);
  const earlierIso = toIso(earlierThisYear);
  expect(formatGitmootMessageTime(earlierIso, undefined, now, "en-US")).toEqual({
   label: "Dec 10, 8:05 AM",
   title: earlierIso,
  });

  const priorYear = new Date(2025, 9, 28, 16, 12, 0);
  const priorIso = toIso(priorYear);
  expect(formatGitmootMessageTime(priorIso, undefined, now, "en-US")).toEqual({
   label: "Oct 28, 2025, 4:12 PM",
   title: priorIso,
  });
 });

 test("falls back to entry ts_ms when created_at is absent or unparseable", () => {
  const fallback = new Date(2026, 11, 20, 15, 45, 0);
  const fallbackIso = toIso(fallback);
  expect(formatGitmootMessageTime(undefined, fallback.getTime(), now, "en-GB")).toEqual({
   label: "Yesterday, 15:45",
   title: fallbackIso,
  });
  expect(formatGitmootMessageTime("not-a-date", fallback.getTime(), now, "en-GB")).toEqual({
   label: "Yesterday, 15:45",
   title: fallbackIso,
  });
  expect(formatGitmootMessageTime("not-a-date", 0, now, "en-GB")).toEqual({
   label: "not-a-date",
   title: "not-a-date",
  });
  expect(formatGitmootMessageTime(undefined, 0, now, "en-GB")).toBeNull();
 });
});

describe("gitmootErrorReason", () => {
 test("maps herdr error codes to plain-English explanations", () => {
  expect(gitmootErrorReason(new Error("herdr: gitmoot_missing: not installed"))).toBe("Gitmoot is not installed on this host.");
  expect(gitmootErrorReason(new Error("herdr: gitmoot_message_not_found: no row"))).toBe("This message was not found in Gitmoot.");
  expect(gitmootErrorReason(new Error("herdr: invalid_params: bad id"))).toBe("Invalid message ID.");
  expect(gitmootErrorReason(new Error("herdr: gitmoot_failed: exit 1"))).toBe("Gitmoot could not read this message.");
 });
});

describe("8B Gitmoot card and sheet", () => {
 const originalDocument = globalThis.document;
 let doc: FakeDocument;

 beforeEach(() => {
  doc = new FakeDocument();
  globalThis.document = doc as unknown as Document;
  forgetGitmootMessages();
 });
 afterEach(() => {
  forgetGitmootMessages();
  globalThis.document = originalDocument;
 });

 const flush = () => Bun.sleep(5);
 const allText = (node: { textContent?: string | null; children?: Iterable<unknown> }): string => {
  const parts: string[] = [];
  if (node.textContent) parts.push(node.textContent);
  if (node.children) {
   for (const child of node.children) parts.push(allText(child as { textContent?: string | null; children?: Iterable<unknown> }));
  }
  return parts.join(" ");
 };
 const renderMd = (text: string) => {
  const div = document.createElement("div");
  div.className = "chat-markdown";
  div.textContent = text;
  return div;
 };

 test("capability gating and guest mode never call gitmoot.message.show and show fallback", async () => {
  const entry: Entry = { kind: "note", id: "n2", ts_ms: 0, source: "gitmoot", body: SINGLE_BODY };
  let calls = 0;
  const fetchMessage = async () => { calls++; throw new Error("should not be called"); };

  const oldServerDialog = openGitmootNoteSheet({
   entry,
   cacheScope: "m1",
   canFetch: false,
   isGuest: false,
   fetchMessage,
   renderMarkdown: renderMd,
  });
  await flush();
  expect(calls).toBe(0);
  expect(allText(oldServerDialog)).toContain("herdrup-ci: design draft at /tmp/draft.md");
  expect(allText(oldServerDialog)).toContain("does not support gitmoot.message.show");
  oldServerDialog.remove();

  const guestDialog = openGitmootNoteSheet({
   entry,
   cacheScope: "m1",
   canFetch: true,
   isGuest: true,
   fetchMessage,
   renderMarkdown: renderMd,
  });
  await flush();
  expect(calls).toBe(0);
  expect(allText(guestDialog)).toContain("not available in shared views");
  guestDialog.remove();
 });

 test("sheet fetches messages in parallel, renders full markdown, caches results, and shows per-message errors", async () => {
  const entry: Entry = {
   kind: "note",
   id: "n3",
   ts_ms: 0,
   source: "gitmoot",
   body: [
    "gitmoot reply event for org-reply:herdr-app: New inbox activity; gitmoot message inbox. 2 messages: 702409, 702411.",
    "message 702409 [message] thread 701636 from fleetup; gitmoot message show 702409: FLEETUP: Both are rolled to 0.9.5-preview",
    "message 702411 [message] thread 702411 from herdrup-ci; gitmoot message show 702411: herdrup-ci: profiled iphone-app (~31 min)",
    "",
    "Message IDs: 702409, 702411.",
   ].join("\n"),
   message_ids: ["702409", "702411"],
  };
  const requested: string[] = [];
  const fetchMessage = async (id: string): Promise<GitmootMessage> => {
   requested.push(id);
   if (id === "702409") {
    return {
     id: "702409",
     thread_id: "701636",
     reply_to: "702393",
     from: "fleetup",
     to: "herdr-app",
     kind: "message",
     created_at: "2026-12-20 14:33:11",
     message: "FULL BODY 702409",
    };
   }
   throw new Error("herdr: gitmoot_message_not_found: missing 702411");
  };

  const dialog = openGitmootNoteSheet({
   entry,
   cacheScope: "m1",
   canFetch: true,
   isGuest: false,
   fetchMessage,
   renderMarkdown: renderMd,
  });
  await flush();

  expect(requested).toEqual(["702409", "702411"]);
  const items = [...dialog.querySelectorAll("article")];
  expect(items.length).toBe(2);
  expect(allText(items[0]!)).toContain("FULL BODY 702409");
  expect(allText(items[0]!)).toContain("#702409 · thread #701636 · reply-to #702393");
  expect(allText(items[1]!)).toContain("herdrup-ci: profiled iphone-app (~31 min)");
  expect(allText(items[1]!)).toContain("This message was not found in Gitmoot.");
  dialog.remove();

  // Re-opening uses the session cache for 702409 and only retries the failed 702411.
  requested.length = 0;
  const dialog2 = openGitmootNoteSheet({
   entry,
   cacheScope: "m1",
   canFetch: true,
   isGuest: false,
   fetchMessage,
   renderMarkdown: renderMd,
  });
  await flush();
  expect(requested).toEqual(["702411"]);
  dialog2.remove();
 });

 test("sheet formats received time like chat labels with full timestamp tooltip and falls back to entry ts_ms", async () => {
  const now = new Date();
  const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 24, 15);
  const yesterdayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 14, 33, 11);
  const olderDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 10, 8, 5, 0);

  const todayIso = todayDate.toISOString().replace(".000Z", "Z");
  const yesterdaySqlite = yesterdayDate.toISOString().replace("T", " ").replace(".000Z", "");
  const fallbackMs = olderDate.getTime();

  const expectedLabel = (ms: number) => {
   const { day, time } = chatDayLabel(ms, now);
   return day === "Today" ? time : `${day}, ${time}`;
  };

  const entry: Entry = {
   kind: "note",
   id: "n-time",
   ts_ms: fallbackMs,
   source: "gitmoot",
   body: [
    "gitmoot reply event for org-reply:herdr-app: New inbox activity; gitmoot message inbox. 3 messages: 702409, 702411, 702424.",
    "message 702409 [message] thread 701636 from fleetup; gitmoot message show 702409: Today message",
    "message 702411 [message] thread 702411 from herdrup-ci; gitmoot message show 702411: Yesterday message",
    "message 702424 [message] thread 702424 from jarvis; gitmoot message show 702424: Fallback message",
    "",
    "Message IDs: 702409, 702411, 702424.",
   ].join("\n"),
   message_ids: ["702409", "702411", "702424"],
  };

  const fetchMessage = async (id: string): Promise<GitmootMessage> => {
   if (id === "702409") {
    return {
     id: "702409",
     from: "fleetup",
     to: "herdr-app",
     kind: "message",
     created_at: todayIso,
     message: "Body today",
    };
   }
   if (id === "702411") {
    return {
     id: "702411",
     from: "herdrup-ci",
     to: "herdr-app",
     kind: "message",
     created_at: yesterdaySqlite,
     message: "Body yesterday",
    };
   }
   throw new Error("herdr: gitmoot_message_not_found: missing 702424");
  };

  const dialog = openGitmootNoteSheet({
   entry,
   cacheScope: "m-time",
   canFetch: true,
   isGuest: false,
   fetchMessage,
   renderMarkdown: renderMd,
  });
  await flush();

  const items = [...dialog.querySelectorAll("article")];
  expect(items.length).toBe(3);

  const time0 = items[0]!.querySelector(".chat-gm-item-time") as HTMLElement | null;
  expect(time0?.textContent).toBe(expectedLabel(todayDate.getTime()));
  expect(time0?.textContent).not.toContain("T");
  expect(time0?.title).toBe(todayIso);

  const time1 = items[1]!.querySelector(".chat-gm-item-time") as HTMLElement | null;
  expect(time1?.textContent).toBe(expectedLabel(yesterdayDate.getTime()));
  expect(time1?.title).toBe(yesterdaySqlite);

  const time2 = items[2]!.querySelector(".chat-gm-item-time") as HTMLElement | null;
  expect(time2?.textContent).toBe(expectedLabel(fallbackMs));
  expect(time2?.title).toBe(olderDate.toISOString().replace(".000Z", "Z"));

  dialog.remove();

  // Unparsed fallback note (count === 0) also shows the note entry's ts_ms time.
  const unparsedDialog = openGitmootNoteSheet({
   entry: {
    kind: "note",
    id: "n-unparsed",
    ts_ms: fallbackMs,
    source: "gitmoot",
    from: "jarvis",
    body: "Plain unparsed gitmoot body",
   },
   cacheScope: "m-time",
   canFetch: false,
   isGuest: false,
   fetchMessage,
   renderMarkdown: renderMd,
  });
  await flush();
  const unparsedTime = unparsedDialog.querySelector(".chat-gm-item-time") as HTMLElement | null;
  expect(unparsedTime?.textContent).toBe(expectedLabel(fallbackMs));
  expect(unparsedTime?.title).toBe(olderDate.toISOString().replace(".000Z", "Z"));
  unparsedDialog.remove();
 });
});
