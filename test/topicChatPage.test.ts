// An open topic as the agent's page draws it (interaction.ts with topicsView.ts TopicChat), on the
// shared fake document (fakeDom.ts) with Go answered here: the Inbox's rows under the topic's
// conversation, its width handles, and the Inbox's own composer lent to the topic (the grow handle,
// files pasted or dropped as chips, saved prompts and the mic); and a handover between the Inbox
// and a topic (relay) as both chats draw it; and the chat's up arrow to the owner's previous prompt.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FakeDocument, FakeElement } from "./fakeDom";
import { openStatus } from "./openStatus";
import { importPage } from "./importPage";
import type { AgentTarget, GramAttachment, GuestChat } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import { CHAT_POLL_CI_COLD_MS, CHAT_POLL_FAST_MS, CHAT_POLL_IDLE_MS, CHAT_POLL_OWNER_ACTIVE_MS, CHAT_POLL_OWNER_IDLE_MS, CHAT_POLL_OWNER_MS, CHAT_SEND_FOLLOW_MS } from "../src/chatPoll";

// DOMPurify needs a real DOM, which Bun lacks: a message's markdown is its text here, with
// Markdown links materialized as `<a>` children so focus-retention tests can target real links.
mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  for (const match of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g)) {
   const link = document.createElement("a");
   link.href = match[2]!;
   link.textContent = match[1]!;
   body.append(link);
  }
  return body;
 },
 inlineMarkdown: (text: string) => {
  const line = document.createElement("span");
  line.textContent = text;
  return line;
 },
}));

type Answer = (...args: unknown[]) => unknown;

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
/** Go's events as the page subscribed to them (mygo.on), and the calls it made (mygo.call). */
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, Answer> = {};
/** Every ResizeObserver the page made, with the elements it watches. */
const observers: { run: () => void; watched: Set<unknown> }[] = [];
let page: typeof Interaction;
/** Whether topics.css's container query puts the sidebar over the conversation (a phone): what the
 *  page reads as the sidebar's --topics-overlay, which the fake document cannot compute. */
let overlayCSS = false;

function emit(name: string, payload: unknown) { for (const l of listeners.get(name) ?? []) l(payload); }
/** Lets the page's pending calls and their follow-ups run (no clock involved). */
async function settle() { for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve)); }
/** The page resizes: every observer watching node runs, as a browser's would. */
function resized(node: FakeElement) { for (const o of observers) if (o.watched.has(node)) o.run(); }

const TOPIC = { topicID: "t1", title: "Board pack", createdMs: Date.now() - 60_000 };
const target = { machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget;
function file(name: string): GramAttachment {
 return { path: `/tmp/${name}`, name, mime: "application/pdf", isImage: false, size: 2048, state: "ready", label: "2 KB", fraction: 1, determinate: true, indeterminate: false, failed: false };
}
/** A topic page as herdr gives it (agent.transcript with topic). */
function topicPage(over: Record<string, unknown> = {}) {
 return JSON.stringify({ after: "a1", session_id: "s1", entries: [], ...over });
}

beforeAll(async () => {
 const globals: Record<string, unknown> = {
  document: doc, HTMLElement: FakeElement, HTMLButtonElement: class {}, HTMLDetailsElement: class {}, HTMLInputElement: class {}, Node: FakeElement,
  window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
  // The ask form's chevrons (symbol.ts symbolNow) read the page's pixel ratio.
  devicePixelRatio: 1,
  localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, String(v)); }, removeItem: (k: string) => { stored.delete(k); } },
  getComputedStyle: () => ({ getPropertyValue: (name: string) => name === "--topics-overlay" && overlayCSS ? "1" : "" }),
  CSS: { escape: (text: string) => text },
  // Reduced motion: a send plays no press animation (the fake elements have no animate()).
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (run: () => void) => setImmediate(run),
  cancelAnimationFrame: clearImmediate,
  // The window a menu fits in (menu.ts placeFloating).
  innerWidth: 1000, innerHeight: 800,
  ResizeObserver: class {
   readonly watched = new Set<unknown>();
   constructor(run: () => void) { observers.push({ run, watched: this.watched }); }
   observe(node: unknown) { this.watched.add(node); }
   unobserve(node: unknown) { this.watched.delete(node); }
   disconnect() { this.watched.clear(); }
  },
  mygo: {
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
   on: (name: string, l: (payload: unknown) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(l);
    return () => listeners.get(name)!.delete(l);
   },
   once: () => () => {},
   call: (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    const answer = answers[method];
    return answer ? Promise.resolve().then(() => answer(...args)) : new Promise(() => {});
   },
  },
 };
 for (const [k, v] of Object.entries(globals)) { saved[k] = G[k]; G[k] = v; }
 // Imported once the fake page stands: the page's modules subscribe to Go's events as they load
 // (or as they loaded under an earlier file's runtime: importPage.ts).
 page = await importPage(() => import("../src/interaction"));
 const detail = doc.createElement("div"); doc.body.append(detail);
 page.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});
afterAll(() => { page.closeInteraction(); for (const [k, v] of Object.entries(saved)) G[k] = v; });
beforeEach(() => { page.closeInteraction(); calls = []; stored.clear(); overlayCSS = false; });

/** Opens the agent's page on its saved choice (Topics or the Inbox's chat); topic is a topic's
 *  page, inbox the Inbox's, or how the Inbox answers its reads (token, after, before, …); view
 *  overrides fields of the agent's view (e.g. askForm), and role Go's other answers for the
 *  reader's role (a guest's or a web owner's), all before the one selection. */
async function openPage(mode: "topics" | "chat", topic: string, inbox: string | ((...args: unknown[]) => string | Promise<string>) = topicPage(), view: Record<string, unknown> = {}, role: Record<string, Answer> = {}) {
 stored.set("chat.ompOpensIn", mode);
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: "p1", name: "herdr-app", harness: "omp", heading: "herdr-app", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [TOPIC], ...view }),
  "Desk.TopicsAvailable": () => true,
  "Desk.PaneMuted": () => false,
  "Desk.TopicTranscript": () => topic,
  "Desk.ChatTranscript": typeof inbox === "function" ? inbox : () => inbox,
  "Desk.SavedPrompts": () => [{ id: "p1", nickname: "Standup", text: "Post the daily standup" }],
  "Desk.TopicsSend": () => ({ mode: "", delivery: "sent" }),
  ...role,
 };
 await page.selectInteraction(target);
 await settle();
}

/** Opens the agent's page on Topics (its saved choice) and the topic in it; transcript is the
 *  topic's page. Returns the page's parts the tests read. */
async function openTopic(transcript: string = topicPage()) {
 await openPage("topics", transcript);
 const row = doc.body.all().find(n => n.tagName === "button" && n.text().includes(TOPIC.title));
 if (!row) throw new Error("no row for the topic");
 row.click();
 await settle();
 const chat = doc.body.all().find(n => n.className === "topic-chat");
 if (!chat) throw new Error("the topic didn't open");
 const slot = chat.all().find(n => n.className === "topic-composer-slot")!;
 const transcriptNode = chat.all().find(n => n.className.includes("topic-transcript"))!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 return { chat, slot, transcript: transcriptNode, token, input: slot.all().find(n => n.tagName === "textarea") };
}
const withClass = (node: FakeElement, cls: string) => node.all().filter(n => n.className.split(" ").includes(cls));
/** A header button of the Topics sidebar by its accessible label. */
const labelled = (label: string) => doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === label)!;
const sidebar = () => doc.body.all().find(n => n.className === "topics-sidebar")!;
const topicsContent = () => doc.body.all().find(n => n.className === "topics-content")!;
const inboxRow = () => doc.body.all().find(n => n.tagName === "button" && n.className.includes("topics-inbox"))!;

test("an open topic draws the Inbox's working dots and model line under its conversation", async () => {
 const { transcript } = await openTopic(topicPage({ working: { intent: "Reading the deck" }, model: { id: "claude-opus-4", provider: "anthropic", thinking_level: "high" } }));
 const working = withClass(transcript, "chat-working");
 expect(working).toHaveLength(1);
 expect(working[0]!.getAttribute("aria-label")).toBe("Working: Reading the deck");
 const model = withClass(transcript, "chat-model");
 expect(model).toHaveLength(1);
 expect(model[0]!.textContent).toContain("claude-opus-4");
 // The rows close the conversation, as under the Inbox.
 expect(transcript.children.at(-1)).toBe(model[0]);
});

test("the conversation's width handles stand over the open topic, the Inbox's hidden", async () => {
 const { chat } = await openTopic();
 const handles = chat.children.filter(n => n.className.startsWith("gcol-handle"));
 expect(handles.map(h => h.className)).toEqual(["gcol-handle leading", "gcol-handle trailing"]);
 chat.clientWidth = 1200; resized(chat);
 expect(handles.every(h => h.shown())).toBe(true);
 // Too narrow to resize: the conversation shows whole, without handles.
 chat.clientWidth = 320; resized(chat);
 expect(handles.some(h => h.shown())).toBe(false);
 const inbox = doc.body.all().filter(n => n.className.startsWith("gcol-handle") && !chat.contains(n));
 expect(inbox).toHaveLength(2);
 expect(inbox.some(h => h.shown())).toBe(false);
});

test("the topic's composer is the Inbox's, with its grow handle sized from the topic's room", async () => {
 const { slot, transcript, input } = await openTopic();
 const handle = slot.all().find(n => n.className === "composer-expand-handle");
 expect(handle).toBeDefined();
 expect(input).toBeDefined();
 expect(input!.placeholder).toBe("Message Board pack");
 // Lines enough to grow and the topic's conversation to grow into: the handle shows.
 transcript.clientHeight = 600;
 input!.value = "one\ntwo\nthree\nfour"; input!.oninput?.(new Event("input"));
 expect(handle!.shown()).toBe(true);
 // No room left in the topic: nothing to grow into.
 transcript.clientHeight = 0;
 input!.value = "one\ntwo\nthree\nfour\nfive"; input!.oninput?.(new Event("input"));
 expect(handle!.shown()).toBe(false);
});

test("a file pasted into the topic's composer becomes a chip there", async () => {
 const { slot, input, token } = await openTopic();
 answers["Desk.PanePasteClipboard"] = (t: unknown) => { emit("pane:attachments", { token: t, files: [file("deck.pdf")], note: "" }); return true; };
 const paste = [...(input!.held.get("paste") ?? [])][0] as ((e: unknown) => void) | undefined;
 expect(paste).toBeDefined();
 let prevented = false;
 paste!({ isTrusted: true, clipboardData: { types: ["Files"], getData: () => "" }, preventDefault: () => { prevented = true; } });
 await settle();
 expect(prevented).toBe(true);
 expect(calls.filter(c => c.method === "Desk.PanePasteClipboard").map(c => c.args)).toEqual([[token, "t1"]]);
 const chips = withClass(slot, "gchip");
 expect(chips.map(c => c.text())).toEqual(["deck.pdf2 KB"]);
 expect(chips[0]!.shown()).toBe(true);
});

test("a file dropped on the topic's composer becomes a chip there", async () => {
 const { slot, input, token } = await openTopic();
 answers["Desk.PaneAttachFiles"] = (t: unknown, _scope: unknown, paths: unknown) => { emit("pane:attachments", { token: t, files: (paths as string[]).map(p => file(p.split("/").pop()!)), note: "" }); };
 doc.pointed = input!;
 emit("mygo:file-drop", { paths: ["/Users/me/notes.pdf"], x: 40, y: 600 });
 await settle();
 expect(calls.filter(c => c.method === "Desk.PaneAttachFiles").map(c => c.args)).toEqual([[token, "t1", ["/Users/me/notes.pdf"]]]);
 expect(withClass(slot, "gchip").map(c => c.text())).toEqual(["notes.pdf2 KB"]);
 // A drop outside the composer attaches nothing.
 doc.pointed = doc.body;
 emit("mygo:file-drop", { paths: ["/Users/me/other.pdf"], x: 40, y: 40 });
 await settle();
 expect(calls.filter(c => c.method === "Desk.PaneAttachFiles")).toHaveLength(1);
});

test("the topic's composer has the mic and the saved prompts, and a saved prompt goes to the topic", async () => {
 const { slot } = await openTopic();
 const mic = slot.all().find(n => n.tagName === "button" && n.className.includes("composer-microphone"));
 expect(mic?.getAttribute("aria-label")).toBe("Dictate");
 expect(mic!.shown()).toBe(true);
 const prompts = slot.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Saved prompts");
 expect(prompts!.shown()).toBe(true);
 prompts!.click();
 await settle();
 // The menu opens on the page (menu.ts), over the composer.
 const standup = slot.ownerDocument.body.all().find(n => n.getAttribute("role") === "menuitem" && n.dataset.label === "Standup");
 expect(standup?.shown()).toBe(true);
 standup!.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsSend").map(c => c.args.slice(1))).toEqual([["t1", "Post the daily standup"]]);
});

// ---- Handovers between the Inbox and a topic (herdr kind "relay", chatRelay.ts) ----

const LONG = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the minutes.`).join("\n\n");
/** herdr #521's relay entry: topic_id only when a topic sent it (the Inbox's has none). */
function relay(id: string, from: string, direction: string, text: string, topicID?: string) {
 return { kind: "relay", id, ts_ms: Date.now() - 1000, from, ...(topicID ? { topic_id: topicID } : {}), direction, text };
}
/** The chat's rows: the topic's when open, else the Inbox's transcript. */
function inboxTranscript() {
 return doc.body.all().find(n => n.className.split(" ").includes("chat-transcript") && !n.className.includes("topic-transcript"))!;
}

test("a handover reads From Inbox in the topic and From topic <title> in the Inbox, left as the agent's text", async () => {
 const { transcript } = await openTopic(topicPage({ entries: [
  relay("r1", "Inbox", "to_topic", "Draft the **board pack** intro."),
  // A sibling topic's handover (batched turns come split per sender: "<id>:<n>").
  relay("r1:1", "Trip", "to_topic", "Dates are fixed.", "t2"),
 ] }));
 const inTopic = withClass(transcript, "relay");
 expect(inTopic).toHaveLength(2);
 expect(inTopic[0]!.className).toBe("chat-message relay");
 expect(inTopic.map(row => withClass(row, "chat-relay-from").map(n => n.textContent))).toEqual([["From Inbox"], ["From topic Trip"]]);
 expect(withClass(inTopic[0]!, "chat-markdown").map(n => n.textContent)).toEqual(["Draft the **board pack** intro."]);
 // Not the owner's bubble.
 expect(withClass(transcript, "user")).toEqual([]);

 page.closeInteraction();
 const older = { kind: "user", id: "u1", ts_ms: Date.now() - 500, text: "<irc>\nAsked by Inbox (`Main`):\n\nOld shape" };
 await openPage("chat", topicPage(), topicPage({ entries: [relay("r2", "Board pack", "to_inbox", "The intro is drafted.", "t1"), older] }));
 const inbox = inboxTranscript();
 const inInbox = withClass(inbox, "relay");
 expect(withClass(inInbox[0]!, "chat-relay-from").map(n => n.textContent)).toEqual(["From topic Board pack"]);
 // An older herdr's handover (kind "user") stays the owner's bubble, as before.
 const bubbles = withClass(inbox, "user");
 expect(bubbles).toHaveLength(1);
 expect(bubbles[0]!.text()).toContain("Old shape");
});

test("a long handover folds after about six lines with Show all; a short one has no toggle", async () => {
 const { transcript } = await openTopic(topicPage({ entries: [relay("r3", "Inbox", "to_topic", LONG), relay("r4", "Inbox", "to_topic", "Short.")] }));
 const [long, short] = withClass(transcript, "relay");
 const body = (row: FakeElement) => withClass(row, "chat-relay-body")[0]!;
 const toggle = (row: FakeElement) => withClass(row, "chat-relay-toggle")[0]!;
 expect(body(long!).dataset.folded).toBe("true");
 // Laid out: the long body runs past its six-line fold, the short one fits.
 body(long!).scrollHeight = 480; body(long!).clientHeight = 150; resized(body(long!));
 body(short!).scrollHeight = 24; body(short!).clientHeight = 24; resized(body(short!));
 expect(toggle(long!).shown()).toBe(true);
 expect(toggle(long!).textContent).toBe("Show all");
 expect(toggle(short!).shown()).toBe(false);
 toggle(long!).click();
 expect(body(long!).dataset.folded).toBe("false");
 expect(toggle(long!).textContent).toBe("Show less");
 // A capsule, as every button.
 expect(toggle(long!).className.split(" ")).toContain("button-compact");
 toggle(long!).click();
 expect(body(long!).dataset.folded).toBe("true");
 expect(toggle(long!).textContent).toBe("Show all");
});

// Post-merge review of #528 (P3): the topic redrew every row on each read, so a reader's Show less
// lost its focus when the topic changed; an unchanged row now stays attached, as the Inbox's do.
test("an unfolded handover keeps its row and its focus when the topic reads again", async () => {
 const { transcript, token } = await openTopic(topicPage({ entries: [relay("r5", "Inbox", "to_topic", LONG)] }));
 const row = withClass(transcript, "relay")[0]!;
 const body = withClass(row, "chat-relay-body")[0]!, toggle = withClass(row, "chat-relay-toggle")[0]!;
 body.scrollHeight = 480; body.clientHeight = 150; resized(body);
 toggle.click(); toggle.focus();
 const reads = calls.filter(c => c.method === "Desk.TopicTranscript").length;
 emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "idle", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicTranscript").length).toBeGreaterThan(reads);
 expect(withClass(transcript, "relay")[0]).toBe(row);
 expect(doc.activeElement).toBe(toggle);
 expect(toggle.textContent).toBe("Show less");
});

// herdr 31bd88e6 projects held entries otherwise, so a cursor read before the update fails its
// hash check for good (cursor_expired, "reload the newest page"): the chat stayed on the old view
// and said so, and Refresh read the same cursor again. Now the Inbox and a topic start over from
// their newest page, as Refresh and ⌘R always do; an older page's expired cursor stops paging.
const EXPIRED = "herdr: cursor_expired: the transcript changed under this cursor; reload the newest page";
const reply = (id: string, text: string) => ({ kind: "reply", id, ts_ms: Date.now() - 500, text });
function refreshButton() { return doc.body.all().find(n => n.getAttribute("aria-label") === "Refresh")!; }
function startedOver(node: FakeElement) {
 const text = node.text();
 return [text.includes("The newest page"), text.includes("Projected before the update"), doc.body.text().includes("cursor_expired")];
}

test("a topic whose cursor herdr expired starts over from its newest page", async () => {
 const { transcript, token } = await openTopic(topicPage({ entries: [reply("old", "Projected before the update")] }));
 const reads: unknown[] = [];
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown) => {
  reads.push(after);
  if (after) throw new Error(EXPIRED);
  return topicPage({ after: "a2", entries: [reply("n1", "The newest page")] });
 };
 emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "idle", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
 await settle();
 expect(reads).toEqual(["a1", ""]);
 expect(startedOver(transcript)).toEqual([true, false, false]);
});

test("the Inbox whose cursor herdr expired starts over from its newest page", async () => {
 // A session of its own: the Inbox remembers the agent's chat across openings.
 const session = { session_id: "s-expired" };
 await openPage("chat", topicPage(), topicPage({ ...session, entries: [reply("old", "Projected before the update")] }));
 page.closeInteraction();
 // Reopened, the Inbox draws the chat it remembers and reads on from its after cursor.
 const reads: unknown[] = [];
 await openPage("chat", topicPage(), (_token: unknown, after: unknown) => {
  reads.push(after);
  if (after) throw new Error(EXPIRED);
  return topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] });
 });
 expect(reads).toEqual(["a1", ""]);
 expect(startedOver(inboxTranscript())).toEqual([true, false, false]);
});

test("Refresh and ⌘R start the Inbox and an open topic over from their newest page, never from the held cursor", async () => {
 const session = { session_id: "s-refresh" };
 await openPage("chat", topicPage(), topicPage({ ...session, entries: [reply("old", "Projected before the update")] }));
 const reads: unknown[] = [];
 answers["Desk.ChatTranscript"] = (_token: unknown, after: unknown) => { reads.push(after); return topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] }); };
 refreshButton().click();
 await settle();
 expect(reads).toEqual([""]);
 expect(startedOver(inboxTranscript())).toEqual([true, false, false]);

 page.closeInteraction();
 const { transcript } = await openTopic(topicPage({ entries: [reply("old", "Projected before the update")] }));
 const topicReads: unknown[] = [];
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown) => { topicReads.push(after); return topicPage({ after: "a2", entries: [reply("n1", "The newest page")] }); };
 const listed = calls.filter(c => c.method === "Desk.TopicsRefresh").length;
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(topicReads).toEqual([""]);
 expect(calls.filter(c => c.method === "Desk.TopicsRefresh").length).toBe(listed + 1);
 expect(startedOver(transcript)).toEqual([true, false, false]);
});

// ⌘R that WKWebView keeps from the page (its window's first responder elsewhere) reaches the macOS
// menu bar's View > Refresh, which asks the page for the same Refresh (tray.go menuBar).
test("the menu bar's Refresh starts the shown Inbox over from its newest page, and does nothing without a page", async () => {
 const session = { session_id: "s-menu-refresh" };
 await openPage("chat", topicPage(), topicPage({ ...session, entries: [reply("old", "Projected before the update")] }));
 const reads: unknown[] = [];
 answers["Desk.ChatTranscript"] = (_token: unknown, after: unknown) => { reads.push(after); return topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] }); };
 emit("refresh:chosen", true);
 await settle();
 expect(reads).toEqual([""]);
 expect(startedOver(inboxTranscript())).toEqual([true, false, false]);

 page.closeInteraction();
 await settle();
 emit("refresh:chosen", true);
 await settle();
 expect(reads).toEqual([""]);
});

// #565: Refresh and an expired cursor start the Inbox over from its newest page; the question
// still pending in the same session keeps the answer typed into it, not yet sent, and where its
// form stands. Another pending question or session drops it.
const ASK = { id: "q1", answerable: true, questions: [], form_answerable: true, form: { fields: [{ name: "name", kind: "text", title: "What should it be called?", value: "Default name" }] } };
function askPage(over: Record<string, unknown> = {}) { return topicPage({ after: "a2", pending_ask: ASK, ...over }); }
/** Types text into the pending question's field and goes on to its Review step. */
function answerAsk(text: string) {
 const box = withClass(inboxTranscript(), "ask-form-input")[0]!;
 box.value = text; box.dispatchEvent(new Event("input"));
 withClass(inboxTranscript(), "ask-form-next")[0]!.click();
}
/** The answer the question's Review step shows, or null off that step. */
function reviewed() { return withClass(inboxTranscript(), "ask-form-review-answer")[0]?.text() ?? null; }

test("Refresh keeps an unsent answer to the question still pending; another question or session drops it", async () => {
 const session = { session_id: "s565" };
 await openPage("chat", topicPage(), askPage(session), { askForm: true });
 answerAsk("Ledger");
 expect(reviewed()).toBe("Ledger");
 refreshButton().click();
 await settle();
 expect(reviewed()).toBe("Ledger");
 // Another question pending in between: the first one's draft went.
 answers["Desk.ChatTranscript"] = () => askPage({ ...session, pending_ask: { ...ASK, id: "q2" } });
 refreshButton().click();
 await settle();
 answers["Desk.ChatTranscript"] = () => askPage(session);
 refreshButton().click();
 await settle();
 expect(reviewed()).toBeNull();
 // A new session, the same question id.
 answerAsk("Ledger");
 answers["Desk.ChatTranscript"] = () => askPage({ session_id: "s565-next" });
 refreshButton().click();
 await settle();
 expect(reviewed()).toBeNull();
});

// #572: a new session pending the same question with the same payload draws a card of its own:
// the field starts from the agent's value, and Next moves that card on, not the old one's state.
test("a new session's same question draws a fresh form whose Next moves on", async () => {
 await openPage("chat", topicPage(), askPage({ session_id: "s572" }), { askForm: true });
 const typed = withClass(inboxTranscript(), "ask-form-input")[0]!;
 typed.value = "Ledger"; typed.dispatchEvent(new Event("input"));
 answers["Desk.ChatTranscript"] = () => askPage({ session_id: "s572-next" });
 refreshButton().click();
 await settle();
 expect(withClass(inboxTranscript(), "ask-form-input")[0]!.value).toBe("Default name");
 withClass(inboxTranscript(), "ask-form-next")[0]!.click();
 expect(reviewed()).toBe("Default name");
});

// #571: herdr refused the submit (ask_form_moved: the Terminal's form changed), and the Review
// step offered only the Terminal. Refresh reloads the form, which may be answerable again: the
// refusal goes, the unsent answer and its step stay, and Submit sends it.
test("Refresh drops a question's terminal-only refusal and keeps its unsent answer at Review", async () => {
 await openPage("chat", topicPage(), askPage({ session_id: "s571" }), { askForm: true });
 answers["Desk.ChatAnswerForm"] = () => ({ code: "ask_form_moved", message: "the form changed" });
 answerAsk("Ledger");
 withClass(inboxTranscript(), "ask-form-submit")[0]!.click();
 await settle();
 expect([withClass(inboxTranscript(), "ask-form-submit").length, withClass(inboxTranscript(), "chat-question-terminal").length]).toEqual([0, 1]);
 refreshButton().click();
 await settle();
 expect([reviewed(), withClass(inboxTranscript(), "chat-question-terminal").length]).toEqual(["Ledger", 0]);
 withClass(inboxTranscript(), "ask-form-submit")[0]!.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.ChatAnswerForm").map(c => c.args[2])).toEqual([{ name: { text: "Ledger" } }, { name: { text: "Ledger" } }]);
});

// #576: the refusal goes only with the page that Refresh publishes. A Refresh whose read fails
// keeps herdr's ask_form_moved refusal: the card still offers only the Terminal, never Submit.
test("a Refresh that fails keeps a question's terminal-only refusal", async () => {
 await openPage("chat", topicPage(), askPage({ session_id: "s576" }), { askForm: true });
 answers["Desk.ChatAnswerForm"] = () => ({ code: "ask_form_moved", message: "the form changed" });
 answerAsk("Ledger");
 withClass(inboxTranscript(), "ask-form-submit")[0]!.click();
 await settle();
 answers["Desk.ChatTranscript"] = () => { throw new Error("herdr: unavailable: herdr is restarting"); };
 refreshButton().click();
 await settle();
 expect([withClass(inboxTranscript(), "ask-form-submit").length, withClass(inboxTranscript(), "chat-question-terminal").length]).toEqual([0, 1]);
 expect(calls.filter(c => c.method === "Desk.ChatAnswerForm").length).toBe(1);
});

// #581: an older page already being read when Refresh is pressed comes back cursor_expired
// before Refresh's page lands. Refresh already owes the newest page: the older page's recovery
// starts no poll of its own, which would supersede Refresh and keep the refusal it drops.
test("an older page that expires while Refresh reads leaves Refresh to drop the question's refusal", async () => {
 const session = { session_id: "s581", before: "b1" };
 const older = Promise.withResolvers<string>(), newest = Promise.withResolvers<void>();
 let held = false;
 const reads: string[] = [];
 await openPage("chat", topicPage(), async (_token: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  if (before) return older.promise;
  if (held && !after) await newest.promise;
  return askPage(session);
 }, { askForm: true });
 // The top is in view as the chat lands: its older page is being read (checkTop). (Its first
 // read may go on from the chat an earlier test left remembered.)
 expect(reads.at(-1)).toBe("|b1");
 answers["Desk.ChatAnswerForm"] = () => ({ code: "ask_form_moved", message: "the form changed" });
 answerAsk("Ledger");
 withClass(inboxTranscript(), "ask-form-submit")[0]!.click();
 await settle();
 expect(withClass(inboxTranscript(), "chat-question-terminal").length).toBe(1);
 held = true; reads.length = 0;
 refreshButton().click();
 await settle();
 older.reject(new Error(EXPIRED));
 await settle();
 newest.resolve();
 await settle();
 expect(reads).toEqual(["|"]);
 expect([reviewed(), withClass(inboxTranscript(), "chat-question-terminal").length, withClass(inboxTranscript(), "ask-form-submit").length]).toEqual(["Ledger", 0, 1]);
});

/** A prompt history row sent from the app that replied (chatJumpMine OpenedPrompt), sent a
 *  second before `now`, no earlier send with its words. */
function repliedRow(text: string, replyText: string, now: number) {
 return { text, created_unix_ms: now - 1_000, via: "chat", author: "owner", state: "replied", replied_unix_ms: now, reply: replyText, twinned: false } as const;
}
/** Lays out every row drawn from now on: row u1 at 1200 px in the chat's 3000 px of content, the
 *  rest at its top, in a 600 px view, scrolled to the end. Open's outline glides u1 to 1188 (the
 *  up arrow's 12 px margin); the tail is 2400. Returns the undo. */
function layOutDrawn(): () => void {
 const scroll = doc.body.all().find(n => n.className === "chat-scroll")!;
 scroll.scrollHeight = 3000; scroll.clientHeight = 600; scroll.scrollTop = 2400;
 const rect = FakeElement.prototype.getBoundingClientRect;
 FakeElement.prototype.getBoundingClientRect = function (this: FakeElement) {
  const top = this.dataset.id === "u1" ? 1200 - scroll.scrollTop : 0;
  return { left: 0, top, right: 100, bottom: top + 100, width: 100, height: 100 };
 };
 return () => { FakeElement.prototype.getBoundingClientRect = rect; };
}
const chatScrollTop = () => doc.body.all().find(n => n.className === "chat-scroll")!.scrollTop;

// #792: Open pressed while a Refresh over herdr's ask_form_moved refusal is out supersedes
// Refresh's read. The refusal reset rides on Open's read: the form gets Submit back and keeps its
// unsent answer.
test("Open over a pending Refresh still drops the question's terminal-only refusal", async () => {
 const now = Date.now(), held = Promise.withResolvers<void>();
 const live = askPage({ session_id: "s792-refresh", entries: [ownerPrompt("u1", "Name it"), reply("r1", "Named.")] });
 let hold = false;
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async () => { if (hold) { hold = false; await held.promise; } return live; }, { askForm: true });
 answers["Desk.ChatAnswerForm"] = () => ({ code: "ask_form_moved", message: "the form changed" });
 answerAsk("Ledger");
 withClass(inboxTranscript(), "ask-form-submit")[0]!.click();
 await settle();
 expect(withClass(inboxTranscript(), "chat-question-terminal").length).toBe(1);
 hold = true;
 refreshButton().click();
 await settle();
 await page.selectInteraction(target, undefined, false, repliedRow("Name it", "Named.", now));
 await settle();
 const form = () => [reviewed(), withClass(inboxTranscript(), "chat-question-terminal").length, withClass(inboxTranscript(), "ask-form-submit").length];
 expect(form()).toEqual(["Ledger", 0, 1]);
 held.resolve();
 await settle();
 expect(form()).toEqual(["Ledger", 0, 1]);
});

// #792: a cold Open (the agent's page opened by the press) is served by the page's own first
// read: one newest-page request, and the prompt outlined from it.
test("a cold Open reads the newest page once and outlines the prompt from it", async () => {
 const now = Date.now(), first = Promise.withResolvers<void>();
 const live = topicPage({ session_id: "s792-cold", entries: [ownerPrompt("u1", "Ship it"), reply("r1", "Shipped.")] });
 await openPage("chat", topicPage(), () => live, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 page.closeInteraction();
 emit("state:changed", { phase: "idle" });
 answers["Desk.ChatTranscript"] = async () => { await first.promise; return live; };
 calls = [];
 await page.selectInteraction(target, undefined, false, repliedRow("Ship it", "Shipped.", now));
 const undo = layOutDrawn();
 try {
  first.resolve();
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatTranscript")).toHaveLength(1);
  expect(chatScrollTop()).toBe(1188);
 } finally { undo(); }
});

// #792: an automatic older page already being read when Open waits at the tail lands first and
// takes the view off the tail; no reader moved it, so Open's fresh read still outlines the prompt.
test("an older page landing while Open waits does not end it", async () => {
 const now = Date.now(), older = Promise.withResolvers<string>(), newest = Promise.withResolvers<void>();
 let entries: unknown[] = [ownerPrompt("u0", "lint", { ts_ms: now - 60_000 }), reply("r0", "ok")], held = false;
 const reads: string[] = [];
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async (_token: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  if (before) return older.promise;
  if (held) await newest.promise;
  return topicPage({ session_id: "s792-older", before: "b1", entries });
 }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 expect(reads.at(-1)).toBe("|b1");
 held = true;
 entries = [...entries, ownerPrompt("u1", "Ship it"), reply("r1", "Shipped.")];
 await page.selectInteraction(target, undefined, false, repliedRow("Ship it", "Shipped.", now));
 await settle();
 const undo = layOutDrawn();
 try {
  older.resolve(topicPage({ session_id: "s792-older", before: "", entries: [ownerPrompt("o0", "older", { ts_ms: now - 120_000 }), { ...reply("o1", "fine"), ts_ms: now - 110_000 }] }));
  await settle();
  expect(chatScrollTop()).not.toBe(1188);
  newest.resolve();
  await settle();
  expect(chatScrollTop()).toBe(1188);
 } finally { undo(); }
});

/** Lays the chat out (layOutDrawn) as a browser's scroller: an offset written is clamped to the
 *  content, and the app, following the tail, puts it there itself (2400). `height` makes the
 *  content's height live (the rows an older page adds). */
function layOutScroller(height?: () => number): { scroll: FakeElement; undo: () => void } {
 const scroll = doc.body.all().find(n => n.className === "chat-scroll")!;
 let top = 0, fixed = 0;
 Object.defineProperty(scroll, "scrollHeight", { configurable: true, get: () => height?.() ?? fixed, set: (v: number) => { fixed = v; } });
 Object.defineProperty(scroll, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, scroll.scrollHeight - scroll.clientHeight)); } });
 const undo = layOutDrawn();
 resized(scroll);
 return { scroll, undo };
}
/** Opens the Inbox and presses Open on "Ship it", whose turn the newest read Open waits for
 *  brings, that read held until `land()`; the chat laid out (layOutScroller) at its tail. */
async function pendingOpen(session: string, over: Record<string, unknown> = {}, view: Record<string, unknown> = {}) {
 const now = Date.now(), newest = Promise.withResolvers<void>();
 let entries: unknown[] = [ownerPrompt("u0", "lint", { ts_ms: now - 60_000 }), reply("r0", "ok")], held = false;
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async () => {
  if (held) await newest.promise;
  return topicPage({ session_id: session, entries, ...over });
 }, { topicSessions: [], ...view }, { "Desk.TopicsAvailable": () => false });
 held = true;
 entries = [...entries, ownerPrompt("u1", "Ship it"), reply("r1", "Shipped.")];
 await page.selectInteraction(target, undefined, false, repliedRow("Ship it", "Shipped.", now));
 await settle();
 return { ...layOutScroller(), land: async () => { newest.resolve(); await settle(); } };
}
/** A touch event with one finger at (x, y). */
function touchAt(type: string, y: number, x = 50): Event {
 return Object.assign(new Event(type), { touches: [{ clientX: x, clientY: y }] });
}
/** Stacks the Inbox chat's rows for the app's offset arithmetic: each child of the transcript at
 *  the height `height` gives it, one under another from the content's top, in a 600 px view at the
 *  top of the page whose offset is clamped to the content. Not a browser's layout (no margins that
 *  collapse, no least height, interaction.css): the reading place's geometry is checked in Chromium
 *  and WebKit (open-anchor.mjs). `y(id)`: row id's top in the view. */
function layOutColumn(height: (node: FakeElement) => number) {
 const scroll = doc.body.all().find(n => n.className === "chat-scroll")!, rows = inboxTranscript();
 const total = () => rows.children.reduce((sum, node) => sum + height(node), 0);
 let top = 0;
 Object.defineProperty(scroll, "scrollHeight", { configurable: true, get: total });
 Object.defineProperty(scroll, "scrollTop", { configurable: true, get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, total() - scroll.clientHeight)); } });
 scroll.clientHeight = 600;
 const rect = FakeElement.prototype.getBoundingClientRect;
 FakeElement.prototype.getBoundingClientRect = function (this: FakeElement) {
  if (this.parent !== rows) return { left: 0, top: 0, right: 100, bottom: 0, width: 100, height: 0 };
  let at = -top;
  for (const node of rows.children) { if (node === this) break; at += height(node); }
  return { left: 0, top: at, right: 100, bottom: at + height(this), width: 100, height: height(this) };
 };
 const row = (id: string) => rows.children.find(n => n.dataset.id === id)!;
 return { scroll, row, y: (id: string) => row(id).getBoundingClientRect().top, undo: () => { FakeElement.prototype.getBoundingClientRect = rect; } };
}

// #823: the chat reports where it is, not who moved it. An offset the app did not write is the
// reader's and ends a pending Open, whatever drove it (the page sees none of the scrollbar, a key's
// scroll or a selection's autoscroll; here the offset is written as the browser would report it).
test("an offset the app did not write ends a pending Open", async () => {
 const { scroll, undo, land } = await pendingOpen("s823-reader");
 try {
  expect(chatScrollTop()).toBe(2400);
  scroll.scrollTop = 2379;
  scroll.onscroll!(new Event("scroll"));
  await land();
  expect(chatScrollTop()).toBe(2379);
 } finally { undo(); page.closeInteraction(); }
});

// #824 review P1: the browser delivers a wheel's or a touch's scroll after the event, and a held
// read landing in between outlined the prompt first, the reader's gesture lost. A wheel or a
// finger moving the way the chat can scroll ends a pending Open from the event on: the read lands
// and Open moves nothing (the chat, following its tail, stays there). One the chat can't move
// (down at its end) is no reader's scroll and leaves it, as do (#825 review) a Shift wheel, a
// sideways wheel and a sideways swipe, which scroll a table or code block, not the chat.
test("a vertical wheel or touch the chat can move ends a pending Open before its scroll lands; one it can't move or a sideways one leaves it", async () => {
 for (const how of ["wheel-up", "touch-down", "wheel-down", "touch-up", "shift-wheel", "wheel-sideways", "swipe-sideways"] as const) {
  const { scroll, undo, land } = await pendingOpen(`s824-gesture-${how}`);
  try {
   expect(chatScrollTop()).toBe(2400);
   if (how === "wheel-up") scroll.onwheel!({ deltaY: -100, deltaX: 0, shiftKey: false } as WheelEvent);
   if (how === "wheel-down") scroll.onwheel!({ deltaY: 100, deltaX: 0, shiftKey: false } as WheelEvent);
   if (how === "shift-wheel") scroll.onwheel!({ deltaY: -100, deltaX: 0, shiftKey: true } as WheelEvent);
   if (how === "wheel-sideways") scroll.onwheel!({ deltaY: -10, deltaX: -100, shiftKey: false } as WheelEvent);
   if (how.startsWith("touch")) { scroll.dispatchEvent(touchAt("touchstart", 300)); scroll.dispatchEvent(touchAt("touchmove", how === "touch-down" ? 340 : 260)); }
   if (how === "swipe-sideways") { scroll.dispatchEvent(touchAt("touchstart", 300, 50)); scroll.dispatchEvent(touchAt("touchmove", 320, 130)); }
   // No scroll reported yet: the held read lands first.
   await land();
   const ends = how === "wheel-up" || how === "touch-down";
   expect([how, chatScrollTop()]).toEqual([how, ends ? 2400 : 1188]);
  } finally { scroll.dispatchEvent(new Event("touchend")); undo(); page.closeInteraction(); }
 }
});

// #823: Open's own paging through two older pages keeps the row the reader reads where it was
// (keepChatPlace, the app's offsets, which the browser reports), as does a row above it resizing
// meanwhile, and the prompt on the second page is outlined. An offset the app did not write
// between the pages ends it.
test("Open's own paging and a row resizing above keep the reader's row and still outline; a reader's scroll between pages ends it", async () => {
 for (const how of ["none", "row-resized", "reader-scroll"] as const) {
  const now = Date.now(), session = `s823-paging-${how}`;
  const pages = { b1: Promise.withResolvers<string>(), b2: Promise.withResolvers<string>() };
  const said = (id: string, text: string, ts_ms: number) => ownerPrompt(id, text, { ts_ms });
  const answered = (id: string, text: string, ts_ms: number) => ({ ...reply(id, text), ts_ms });
  emit("state:changed", { phase: "idle" });
  await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
   if (before === "b1" || before === "b2") return pages[before].promise;
   return topicPage({ session_id: session, before: "b1", entries: [said("u2", "later", now - 400), answered("r2", "Done.", now - 300)] });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  await page.selectInteraction(target, undefined, false, repliedRow("Ship it", "Shipped.", now));
  await settle();
  // Each row (the day's mark too) 600 px high, unless resized.
  const sized = new Map<FakeElement, number>();
  const { scroll, row, y, undo } = layOutColumn(node => sized.get(node) ?? (node.dataset.id ? 600 : 0));
  resized(scroll);
  try {
   // Open waits at the tail: r2 fills the view.
   const tail = chatScrollTop();
   expect([tail, y("r2")]).toEqual([scroll.scrollHeight - 600, 0]);
   pages.b1.resolve(topicPage({ session_id: session, before: "b2", entries: [said("o0", "middle", now - 600), answered("o1", "Fine.", now - 550)] }));
   await settle();
   // The page's two rows went above r2, which stays where it was; the browser reports the offset.
   expect([chatScrollTop(), y("r2")]).toEqual([tail + 1200, 0]);
   scroll.onscroll!(new Event("scroll"));
   if (how === "row-resized") {
    sized.set(row("o1"), 700); resized(row("o1"));
    expect([chatScrollTop(), y("r2")]).toEqual([tail + 1300, 0]);
    scroll.onscroll!(new Event("scroll"));
   }
   if (how === "reader-scroll") { scroll.scrollTop -= 21; scroll.onscroll!(new Event("scroll")); }
   pages.b2.resolve(topicPage({ session_id: session, before: "", entries: [said("u0", "first", now - 900), said("u1", "Ship it", now - 800), answered("r1", "Shipped.", now - 700)] }));
   await settle();
   scroll.onscroll!(new Event("scroll"));
   // Outlined: u1, under the day's mark and u0, at the top less the up arrow's 12 px margin.
   expect([how, chatScrollTop() === 1188]).toEqual([how, how !== "reader-scroll"]);
  } finally { undo(); page.closeInteraction(); }
 }
});

// #823 (#817, #815, #818 review): a key event is not weighed; only an offset the app did not write
// is the reader's. A key a control takes for itself (the inline form's radio arrows, which it
// consumes) moves no offset: a pending Open still outlines.
const ASK_CHOICE = { id: "q2", answerable: true, questions: [], form_answerable: true, form: { fields: [{ name: "env", kind: "choice", title: "Where?", options: [{ value: "a", label: "Staging" }, { value: "b", label: "Production" }] }] } };
test("a key that moves no offset leaves a pending Open", async () => {
 const { scroll, undo, land } = await pendingOpen("s823-key-form-radio", { after: "a2", pending_ask: ASK_CHOICE }, { askForm: true });
 try {
  const radio = withClass(inboxTranscript(), "ask-form-option").find(n => n.getAttribute("role") === "radio")!;
  const key = new Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperties(key, { key: { value: "ArrowDown" }, shiftKey: { value: false }, target: { value: radio } });
  // Bubbling: the control's own handler first, then the chat's (if any).
  radio.onkeydown!(key as KeyboardEvent);
  scroll.onkeydown?.(key as KeyboardEvent);
  await land();
  expect(chatScrollTop()).toBe(1188);
 } finally { undo(); page.closeInteraction(); }
});

// #824 review P1: the browser's own anchoring is off on the chat, so the app keeps the reader's
// place itself. With no Open pending, a read that redraws an earlier reply taller (or shorter)
// above the view leaves the row the reader reads at the same height in the view; the offset moves
// by as much. At the tail, the chat follows what arrives instead.
test("an earlier reply redrawn taller or shorter keeps the reader's row where it was; at the tail the chat follows", async () => {
 let entries: { id: string }[] = [ownerPrompt("u0", "one"), reply("r0", "short"), ownerPrompt("u1", "two"), reply("r1", "ok"), ownerPrompt("u2", "three"), reply("r2", "done")];
 emit("state:changed", { phase: "idle" });
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), () => topicPage({ session_id: "s824-place", entries }), { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  // Rows 300 px high; a reply that grew, 559.
  const { scroll, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.text().includes("grew") ? 559 : 300);
  try {
   resized(scroll);
   // u1, under the day's mark, u0 and r0, reaches into the view's top: the reader reads it.
   scroll.scrollTop = 1000; scroll.onscroll!(new Event("scroll"));
   const at = y("u1");
   entries = entries.map(e => e.id === "r0" ? reply("r0", "it grew") : e);
   await poll();
   expect([y("u1"), chatScrollTop()]).toEqual([at, 1259]);
   entries = entries.map(e => e.id === "r0" ? reply("r0", "short again") : e);
   await poll();
   expect([y("u1"), chatScrollTop()]).toEqual([at, 1000]);
   // Back at the tail: the rows arriving there are followed.
   scroll.scrollTop = scroll.scrollHeight; scroll.onscroll!(new Event("scroll"));
   entries = [...entries, ownerPrompt("u3", "four"), reply("r3", "streaming")];
   await poll();
   expect(chatScrollTop()).toBe(scroll.scrollHeight - 600);
  } finally { undo(); page.closeInteraction(); }
 });
});

/** Local midday on a fixed day: fixture times a few seconds apart fall on one day, whenever the
 *  test runs (#835 review). */
const NOON = new Date(2026, 5, 15, 12).getTime();
/** The Inbox transcript's row drawn just above row `id` is a day's mark (told by its class: the
 *  keys stay opaque). */
function markAbove(id: string): boolean {
 const rows = inboxTranscript().children, at = rows.findIndex(n => n.dataset.id === id);
 return at > 0 && rows[at - 1]!.className.includes("chat-day");
}

// #825 review P1: a day's mark goes with the earliest prompt of its day, so an older page holding
// more of that day removes the mark the reader saw first. The place is kept by the first message
// row in view instead (the prompt under the mark), which stays at the same height whether the
// page's prompts fall on the same day (the mark moves up) or the day before (it stays).
test("an older page keeps the first message in view where it was when a day's mark tops the view", async () => {
 for (const day of ["same-day", "previous-day"] as const) {
  const older = Promise.withResolvers<string>(), session = `s825-day-${day}`;
  const at = (id: string, text: string, ts_ms: number) => ownerPrompt(id, text, { ts_ms });
  const answered = (id: string, ts_ms: number) => ({ ...reply(id, "ok"), ts_ms });
  emit("state:changed", { phase: "idle" });
  await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
   if (before === "b1") return older.promise;
   return topicPage({ session_id: session, before: "b1", entries: [answered("r0", NOON - 2_000), at("u2", "later", NOON - 1_000), answered("r2", NOON - 900)] });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  // A day's mark 40 px high, every other keyed row 300; Earlier messages takes no room here.
  const { scroll, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-day") ? 40 : 300);
  try {
   resized(scroll);
   // u2's mark tops the view, u2 under it.
   scroll.scrollTop = 300; scroll.onscroll!(new Event("scroll"));
   expect([markAbove("u2"), y("u2")]).toEqual([true, 40]);
   const sent = day === "same-day" ? NOON - 3_000 : NOON - 86_400_000 * 2;
   older.resolve(topicPage({ session_id: session, before: "", entries: [at("u1", "earlier", sent), answered("r1", sent + 100)] }));
   await settle();
   expect([day, markAbove("u2"), y("u2")]).toEqual([day, day === "previous-day", 40]);
  } finally { undo(); page.closeInteraction(); }
 }
});

// #835 review P1: an older page extending the run of thoughts and steps that tops the view takes
// over its work group's key (a group is keyed by its first entry), so the group the reader saw
// first is gone. The next message row under it (noted with it) keeps the place, matched among the
// transcript's own rows only: the group shows a step under the step's own key, which is not the
// group's row. The reply under the group stays where it was.
test("an older page that rekeys the work group topping the view keeps the reply under it where it was", async () => {
 for (const first of ["thinking", "step"] as const) {
  const older = Promise.withResolvers<string>(), session = `s835-work-${first}`;
  const thought = (id: string, ts_ms: number) => ({ kind: "thinking", id, ts_ms, text: `Weighing ${id}.` });
  const at = (ms: number, entry: Record<string, unknown>) => ({ ...entry, ts_ms: ms });
  const opening = first === "step" ? { kind: "step", id: "k2", ts_ms: NOON - 5_000, tool: "run_command", intent: "Run command", detail: "bun test", status: "done" } : thought("k2", NOON - 5_000);
  emit("state:changed", { phase: "idle" });
  await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
   if (before === "b1") return older.promise;
   return topicPage({ session_id: session, before: "b1", entries: [opening, thought("k3", NOON - 4_900), at(NOON - 4_800, reply("r2", "Done.")), ownerPrompt("u3", "next", { ts_ms: NOON - 1_000 }), at(NOON - 900, reply("r3", "ok"))] });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  // A work group 100 px high, a day's mark 40, every other keyed row 300; Earlier messages takes
  // no room here.
  const { scroll, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-work") ? 100 : node.className.includes("chat-day") ? 40 : 300);
  try {
   resized(scroll);
   // The work group tops the view, r2 under it.
   scroll.scrollTop = 0; scroll.onscroll!(new Event("scroll"));
   expect(y("r2")).toBe(100);
   // The page's thought k1 extends the run: the group is now k1's.
   older.resolve(topicPage({ session_id: session, before: "", entries: [ownerPrompt("u1", "earlier", { ts_ms: NOON - 10_000 }), thought("k1", NOON - 9_000)] }));
   await settle();
   expect([first, inboxTranscript().children.some(n => n.dataset.id === "k2"), y("r2")]).toEqual([first, false, 100]);
  } finally { undo(); page.closeInteraction(); }
 }
});

// #884 review P1: a work-only newest page, its Thought opened while the older page is read and the
// reader 24 px into it. The page extends the run, which rekeys the group (k2 -> k1) and closes it:
// no row the place noted is drawn. The group's new row comes to the view's top as far as the rows
// reach (the offset stops at their end), not screens below it, where keeping the old group's
// distance to the rows' end (the height it showed open) would put it.
test("an older page that rekeys and closes the open work group the reader is in keeps the group in view", async () => {
 const older = Promise.withResolvers<string>(), session = "s884-open-group";
 const thought = (id: string, ts_ms: number) => ({ kind: "thinking", id, ts_ms, text: `Weighing ${id}.` });
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
  if (before === "b1") return older.promise;
  return topicPage({ session_id: session, before: "b1", entries: [thought("k2", NOON - 5_000), thought("k3", NOON - 4_900)] });
 }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 // A work group 2000 px high while a disclosure in it is open, else 100; a day's mark 40; every
 // other keyed row 300. Earlier messages takes no room here.
 const open = (node: FakeElement) => node.querySelectorAll("details").some(d => d.open);
 const { scroll, row, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-work") ? (open(node) ? 2000 : 100) : node.className.includes("chat-day") ? 40 : 300);
 try {
  resized(scroll);
  row("k2").querySelectorAll("details")[0]!.open = true; resized(row("k2"));
  scroll.scrollTop = 24; scroll.onscroll!(new Event("scroll"));
  expect(y("k2")).toBe(-24);
  const talk = Array.from({ length: 10 }, (_, i) => i % 2 ? { ...reply(`o${i}`, "ok"), ts_ms: NOON - 20_000 + i * 100 } : ownerPrompt(`o${i}`, `ask ${i}`, { ts_ms: NOON - 20_000 + i * 100 }));
  older.resolve(topicPage({ session_id: session, before: "", entries: [...talk, thought("k1", NOON - 9_000)] }));
  await settle();
  // The rows end at the view's bottom, the closed group (100 px) last.
  expect([inboxTranscript().children.some(n => n.dataset.id === "k2"), open(row("k1")), y("k1")]).toEqual([false, false, 500]);
 } finally { undo(); page.closeInteraction(); }
});

// #892 review P1: a live after page without `resent` that may replay unloaded history makes the
// chat read its newest page again, which both extends and rekeys the work group (k2 -> k1) at the
// front and appends replies after it. The old group was the only row the place noted (one row
// from the end): counting from the end would bring the last new reply to the view's top. The
// group whose run holds the old key (k1's) comes to the view's top instead.
test("a live reread that rekeys the work group and appends replies does not anchor to the last reply", async () => {
 const session = "s892-reread", thought = (id: string, ts_ms: number) => ({ kind: "thinking", id, ts_ms, text: `Weighing ${id}.` });
 let newest = [thought("k2", NOON - 5_000)];
 emit("state:changed", { phase: "idle" });
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), async (_token: unknown, after: unknown, before: unknown) => {
   if (before === "b1") return new Promise<string>(() => {});
   if (after === "a1") return topicPage({ session_id: session, after: "a2", entries: [ownerPrompt("g0", "replayed", { origin: "other", ts_ms: NOON - 60_000 })] });
   return topicPage({ session_id: session, before: "b1", entries: newest });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  // A work group 700 px high, every other keyed row 300.
  const { scroll, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-work") ? 700 : node.className.includes("chat-day") ? 40 : 300);
  try {
   resized(scroll);
   scroll.scrollTop = 24; scroll.onscroll!(new Event("scroll"));
   expect(y("k2")).toBe(-24);
   newest = [thought("k1", NOON - 9_000), thought("k2", NOON - 5_000), reply("r1", "one"), reply("r2", "two")];
   await poll();
   // Not r2 at the top (the offset stopped at the chat's end, 700, group 700 px above the view):
   // the rekeyed group k1, which holds k2, at the view's top.
   expect([inboxTranscript().children.some(n => n.dataset.id === "k2"), chatScrollTop(), y("k1")]).toEqual([false, 0, 0]);
  } finally { undo(); page.closeInteraction(); }
 });
});

// #900 review P1: the group read was last. The newest page read again extends and rekeys it (k2 ->
// k1) and appends its reply and a new prompt whose own work group (k3) is now last. The group's
// count from the end (1) would bring k3 to the view's top; k3's run does not hold the old key k2,
// k1's does: k1 comes to the view's top.
test("a live reread that appends a new turn with its own work group does not anchor to the new group", async () => {
 const session = "s900-reread", thought = (id: string, ts_ms: number) => ({ kind: "thinking", id, ts_ms, text: `Weighing ${id}.` });
 let newest = [thought("k2", NOON - 5_000)];
 emit("state:changed", { phase: "idle" });
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), async (_token: unknown, after: unknown, before: unknown) => {
   if (before === "b1") return new Promise<string>(() => {});
   if (after === "a1") return topicPage({ session_id: session, after: "a2", entries: [ownerPrompt("g0", "replayed", { origin: "other", ts_ms: NOON - 60_000 })] });
   return topicPage({ session_id: session, before: "b1", entries: newest });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  // A work group 700 px high, every other keyed row 300.
  const { scroll, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-work") ? 700 : node.className.includes("chat-day") ? 40 : 300);
  try {
   resized(scroll);
   scroll.scrollTop = 24; scroll.onscroll!(new Event("scroll"));
   expect(y("k2")).toBe(-24);
   newest = [thought("k1", NOON - 9_000), thought("k2", NOON - 5_000), reply("r1", "one"), ownerPrompt("u2", "next", { ts_ms: NOON - 1_000 }), thought("k3", NOON - 900)];
   await poll();
   expect([inboxTranscript().children.some(n => n.dataset.id === "k2"), chatScrollTop(), y("k1")]).toEqual([false, 0, 0]);
  } finally { undo(); page.closeInteraction(); }
 });
});

/** #901 review P1: a work-only newest page (k2, k3), its Thought opened and the reader 24 px into
 *  it. A live after page that may replay unloaded history makes the chat read its newest page
 *  again: ten older rows and k1 before k2 (rekeying the group k2 -> k1 and closing it), then
 *  `appended`. Whether k2 is still drawn, whether k1 is open, and k1's top. */
async function rereadOpenGroup(session: string, appended: Record<string, unknown>[]): Promise<unknown[]> {
 const thought = (id: string, ts_ms: number) => ({ kind: "thinking", id, ts_ms, text: `Weighing ${id}.` });
 let newest: Record<string, unknown>[] = [thought("k2", NOON - 5_000), thought("k3", NOON - 4_900)];
 emit("state:changed", { phase: "idle" });
 let shown: unknown[] = [];
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), async (_token: unknown, after: unknown, before: unknown) => {
   if (before === "b1") return new Promise<string>(() => {});
   if (after === "a1") return topicPage({ session_id: session, after: "a2", entries: [ownerPrompt("g0", "replayed", { origin: "other", ts_ms: NOON - 60_000 })] });
   return topicPage({ session_id: session, before: "b1", entries: newest });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  // A work group 2000 px high while a disclosure in it is open, else 100; a day's mark 40; every
  // other keyed row 300.
  const open = (node: FakeElement) => node.querySelectorAll("details").some(d => d.open);
  const { scroll, row, y, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-work") ? (open(node) ? 2000 : 100) : node.className.includes("chat-day") ? 40 : 300);
  try {
   resized(scroll);
   row("k2").querySelectorAll("details")[0]!.open = true; resized(row("k2"));
   scroll.scrollTop = 24; scroll.onscroll!(new Event("scroll"));
   expect(y("k2")).toBe(-24);
   const talk = Array.from({ length: 10 }, (_, i) => i % 2 ? { ...reply(`o${i}`, "ok"), ts_ms: NOON - 20_000 + i * 100 } : ownerPrompt(`o${i}`, `ask ${i}`, { ts_ms: NOON - 20_000 + i * 100 }));
   newest = [...talk, thought("k1", NOON - 9_000), ...newest, ...appended];
   await poll();
   shown = [inboxTranscript().children.some(n => n.dataset.id === "k2"), open(row("k1")), y("k1")];
  } finally { undo(); page.closeInteraction(); }
 });
 return shown;
}

// #901 review P1: the reread also appends a thought to the same run. The raw tail changed, yet the
// group drawn now (k1) still holds the old key k2: it comes to the view's top as far as the rows
// reach (the closed group, 100 px, last at the view's bottom), not screens above it.
test("a reread that rekeys the open work group and extends its run keeps the group in view", async () => {
 expect(await rereadOpenGroup("s901-same-run", [{ kind: "thinking", id: "k4", ts_ms: NOON - 4_800, text: "Weighing k4." }])).toEqual([false, false, 500]);
});

// #901 review P1: the reread also appends a successful turn_end marker, which draws no row.
test("a reread that rekeys the open work group and appends a done turn end keeps the group in view", async () => {
 expect(await rereadOpenGroup("s901-turn-end", [{ kind: "turn_end", id: "e1", ts_ms: NOON - 4_800, status: "done" }])).toEqual([false, false, 500]);
});

// #852 review P1: a page of another session (a rollover) replaces the transcript. None of the old
// session's place applies to its rows: the app writes no offset, the reader's stays. State only:
// the rows' geometry is checked in Chromium and WebKit (open-anchor.mjs rollover).
test("another session's page replacing the transcript keeps nothing of the old session's place", async () => {
 const rows = (session: string, count: number) => ({ session_id: session, entries: Array.from({ length: count }, (_, i) => i % 2 ? reply(`${session}-r${i}`, "ok") : ownerPrompt(`${session}-u${i}`, `ask ${i}`)) });
 let shown = rows("s852-old", 6);
 emit("state:changed", { phase: "idle" });
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), () => topicPage(shown), { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  const { scroll, undo } = layOutColumn(node => !node.dataset.id ? 0 : node.className.includes("chat-day") ? 40 : 300);
  try {
   resized(scroll);
   // The reader reads above the tail.
   scroll.scrollTop = 900; scroll.onscroll!(new Event("scroll"));
   shown = rows("s852-new", 10);
   await poll();
   expect([inboxTranscript().children.some(n => n.dataset.id === "s852-new-r9"), chatScrollTop()]).toEqual([true, 900]);
  } finally { undo(); page.closeInteraction(); }
 });
});

// #825 review P2: at the top, the paging control loading and then failing leaves the chat at its
// top, which the control heads. State only: that its Retry shows whole and takes a click is
// checked in Chromium and WebKit (open-anchor.mjs margin-fast, margin-slow).
test("an older page failing at the top shows Retry with the chat at its top", async () => {
 const older = Promise.withResolvers<string>();
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
  if (before === "b1") return older.promise;
  return topicPage({ session_id: "s825-retry", before: "b1", entries: [ownerPrompt("u0", "one", { ts_ms: NOON - 2_000 }), reply("r0", "ok"), ownerPrompt("u1", "two", { ts_ms: NOON - 1_000 }), reply("r1", "done")] });
 }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 const { scroll, undo } = layOutColumn(node => node.dataset.id ? 300 : 0);
 try {
  const earlier = earlierControl();
  expect(earlier.dataset.state).toBe("loading");
  resized(scroll);
  scroll.scrollTop = 0; scroll.onscroll!(new Event("scroll"));
  older.reject(new Error("offline"));
  await settle();
  expect([earlier.dataset.state, earlier.hidden, chatScrollTop()]).toEqual(["failed", false, 0]);
 } finally { undo(); page.closeInteraction(); }
});

/** The Inbox chat's Earlier messages. */
const earlierControl = () => inboxTranscript().children.find(n => n.className.includes("chat-earlier"))!;

// #890 (#884 review P2): after an older page failed, the reader scrolls 39 px down, within the
// top's region, and presses Refresh. The newest page restores paging and the Retry, which shows
// whole: the chat goes to its top. State only: the Retry's geometry is checked in Chromium and
// WebKit (open-anchor.mjs refresh-retry-clipped).
test("Refresh restoring a failed older page's Retry shows it whole to a reader in the top's region", async () => {
 const older = Promise.withResolvers<string>();
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
  if (before === "b1") return older.promise;
  return topicPage({ session_id: "s890-retry", before: "b1", entries: [ownerPrompt("u0", "one", { ts_ms: NOON - 2_000 }), reply("r0", "ok"), ownerPrompt("u1", "two", { ts_ms: NOON - 1_000 }), reply("r1", "done")] });
 }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 // Earlier messages 44 px high while shown, a day's mark 40, every other keyed row 300.
 const { scroll, undo } = layOutColumn(node => node.className.includes("chat-earlier") ? (node.hidden ? 0 : 44) : !node.dataset.id ? 0 : node.className.includes("chat-day") ? 40 : 300);
 try {
  const earlier = earlierControl();
  resized(scroll);
  scroll.scrollTop = 0; scroll.onscroll!(new Event("scroll"));
  older.reject(new Error("offline"));
  await settle();
  expect([earlier.dataset.state, chatScrollTop()]).toEqual(["failed", 0]);
  scroll.scrollTop = 39; scroll.onscroll!(new Event("scroll"));
  refreshButton().click();
  await settle();
  expect([earlier.dataset.state, earlier.hidden, chatScrollTop()]).toEqual(["failed", false, 0]);
 } finally { undo(); page.closeInteraction(); }
});

// #835 review P2 (#844, #859): a page is fetched anywhere in the top's slop (TOP_SLOP), not just
// at the top. The control loading there takes the chat to its top, so it shows whole whatever the
// margins under it collapse with; its failure leaves the chat there. State only: the control's
// geometry is checked in Chromium and WebKit (open-anchor.mjs margin-fast, margin-slow).
test("an older page fetched short of the top takes the chat to its top, where its failure shows Retry", async () => {
 const older = Promise.withResolvers<string>(), newest = Promise.withResolvers<void>(), reads: unknown[] = [];
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
  if (before) { reads.push(before); return older.promise; }
  await newest.promise;
  return topicPage({ session_id: "s835-retry", before: "b1", entries: [ownerPrompt("u0", "one", { ts_ms: NOON - 2_000 }), reply("r0", "ok"), ownerPrompt("u1", "two", { ts_ms: NOON - 1_000 }), reply("r1", "done")] });
 }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 const { scroll, undo } = layOutColumn(node => node.dataset.id ? 300 : 0);
 try {
  // The chat lands at its tail, its rows overflowing the view: no page is read.
  newest.resolve();
  await settle();
  expect([reads, chatScrollTop()]).toEqual([[], scroll.scrollHeight - 600]);
  // The reader stops 35 px short of the top: the page is read, the chat goes to its top.
  scroll.scrollTop = 35; scroll.onscroll!(new Event("scroll"));
  await settle();
  const earlier = earlierControl();
  expect([reads, earlier.dataset.state, chatScrollTop()]).toEqual([["b1"], "loading", 0]);
  older.reject(new Error("offline"));
  await settle();
  expect([earlier.dataset.state, chatScrollTop()]).toEqual(["failed", 0]);
 } finally { undo(); page.closeInteraction(); }
});

// #835 review P3: a Shift wheel or a sideways one at the top scrolls a table or code block, not the
// chat: it asks for no older page, as it ends no pending Open. A vertical wheel up there asks again.
test("a Shift or sideways wheel at the top asks for no older page; a vertical one does", async () => {
 for (const how of ["shift-wheel", "wheel-sideways", "wheel-up"] as const) {
  const reads: unknown[] = [], session = `s835-wheel-${how}`;
  emit("state:changed", { phase: "idle" });
  await openPage("chat", topicPage(), async (_token: unknown, _after: unknown, before: unknown) => {
   if (before) { reads.push(before); return topicPage({ session_id: session, before: `${before}+`, entries: [] }); }
   return topicPage({ session_id: session, before: "b1", entries: [ownerPrompt("u0", "one"), reply("r0", "ok")] });
  }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
  const scroll = doc.body.all().find(n => n.className === "chat-scroll")!;
  try {
   // The chat's top is in view as it lands: the first older page was read, and the next is offered.
   expect([reads, earlierControl().dataset.state]).toEqual([["b1"], "offer"]);
   if (how === "shift-wheel") scroll.onwheel!({ deltaY: -100, deltaX: 0, shiftKey: true } as WheelEvent);
   if (how === "wheel-sideways") scroll.onwheel!({ deltaY: -10, deltaX: -100, shiftKey: false } as WheelEvent);
   if (how === "wheel-up") scroll.onwheel!({ deltaY: -100, deltaX: 0, shiftKey: false } as WheelEvent);
   await settle();
   expect([how, reads]).toEqual([how, how === "wheel-up" ? ["b1", "b1+"] : ["b1"]]);
  } finally { page.closeInteraction(); }
 }
});

// #824 review P1: a row resizing after it was drawn (an image loading, markdown reflowing, a block
// unfolding) above the row the reader reads leaves that row where it was; one below it moves
// nothing.
test("a row resizing above the reader's row keeps it where it was; one below moves nothing", async () => {
 const entries = [ownerPrompt("u0", "one"), reply("r0", "picture"), ownerPrompt("u1", "two"), reply("r1", "ok"), ownerPrompt("u2", "three"), reply("r2", "done")];
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), () => topicPage({ session_id: "s824-resize", entries }), { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 const sized = new Map<FakeElement, number>();
 const { scroll, row, y, undo } = layOutColumn(node => sized.get(node) ?? (node.dataset.id ? 300 : 0));
 try {
  resized(scroll);
  // u1, under the day's mark, u0 and r0, reaches into the view's top: the reader reads it.
  scroll.scrollTop = 1000; scroll.onscroll!(new Event("scroll"));
  const at = y("u1");
  sized.set(row("r0"), 420); resized(row("r0"));
  expect([y("u1"), chatScrollTop()]).toEqual([at, 1120]);
  sized.set(row("r2"), 900); resized(row("r2"));
  expect([y("u1"), chatScrollTop()]).toEqual([at, 1120]);
 } finally { undo(); page.closeInteraction(); }
});

// #823: output streaming in while Open waits at the tail grows the chat, and the app follows the
// tail (its own offset, which the browser reports): no reader moved, so the prompt is outlined
// once the read lands.
test("the tail followed while output streams in leaves a pending Open", async () => {
 const { scroll, undo, land } = await pendingOpen("s823-follow");
 try {
  for (const height of [3200, 3500]) {
   scroll.scrollHeight = height; resized(inboxTranscript());
   scroll.onscroll!(new Event("scroll"));
  }
  expect(chatScrollTop()).toBe(2900);
  await land();
  expect(chatScrollTop()).toBe(1188);
 } finally { undo(); page.closeInteraction(); }
});

// #823: a glide writes the chat's offset a frame at a time and the browser reports each one: the
// tail glide Open starts from a reader above the tail passes offsets the app wrote one frame at a
// time, all its own, and ends nothing.
test("a glide's passing offsets leave a pending Open", async () => {
 const frames = new Map<number, (now: number) => void>(), saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame, style: globalThis.getComputedStyle };
 let ids = 0;
 const now = Date.now(), newest = Promise.withResolvers<void>();
 let entries: unknown[] = [ownerPrompt("u0", "lint", { ts_ms: now - 60_000 }), reply("r0", "ok")], held = false;
 emit("state:changed", { phase: "idle" });
 await openPage("chat", topicPage(), async () => {
  if (held) await newest.promise;
  return topicPage({ session_id: "s823-glide", entries });
 }, { topicSessions: [] }, { "Desk.TopicsAvailable": () => false });
 const { scroll, undo } = layOutScroller();
 Object.assign(globalThis, {
  requestAnimationFrame: (run: (now: number) => void) => { frames.set(++ids, run); return ids; },
  cancelAnimationFrame: (id: number) => { frames.delete(id); },
  getComputedStyle: () => ({ getPropertyValue: (name: string) => name === "--motion-glide-duration" ? "300ms" : "" }),
 });
 // Runs the frames asked for, `ahead` ms past now.
 const frame = (ahead: number) => { const run = [...frames.values()]; frames.clear(); for (const step of run) step(performance.now() + ahead); };
 try {
  // The reader scrolled above the tail before the press.
  scroll.scrollTop = 1000; scroll.onscroll!(new Event("scroll"));
  held = true;
  entries = [...entries, ownerPrompt("u1", "Ship it"), reply("r1", "Shipped.")];
  await page.selectInteraction(target, undefined, false, repliedRow("Ship it", "Shipped.", now));
  await settle();
  const passed: number[] = [];
  for (const ahead of [75, 150, 225, 400]) {
   frame(ahead); passed.push(chatScrollTop());
   scroll.onscroll!(new Event("scroll"));
  }
  expect(passed.at(-1)).toBe(2400);
  expect(passed.slice(0, -1).every(top => top > 1000 && top < 2400)).toBe(true);
  newest.resolve();
  await settle();
  for (let i = 0; frames.size && i < 20; i++) { frame(400); scroll.onscroll!(new Event("scroll")); }
  expect(chatScrollTop()).toBe(1188);
 } finally {
  Object.assign(globalThis, { requestAnimationFrame: saved.raf, cancelAnimationFrame: saved.caf, getComputedStyle: saved.style });
  undo(); page.closeInteraction();
 }
});

test("the Inbox whose cursor herdr expired keeps an unsent answer to the question still pending", async () => {
 const session = { session_id: "s565-expired" };
 await openPage("chat", topicPage(), askPage(session), { askForm: true });
 page.closeInteraction();
 // Reopened, the Inbox draws the chat it remembers; the owner answers while its after read waits.
 const reads: unknown[] = [];
 const waiting = Promise.withResolvers<string>();
 await openPage("chat", topicPage(), (_token: unknown, after: unknown) => {
  reads.push(after);
  return after ? waiting.promise : askPage(session);
 }, { askForm: true });
 answerAsk("Ledger");
 waiting.reject(new Error(EXPIRED));
 await settle();
 expect(reads).toEqual(["a2", ""]);
 expect(reviewed()).toBe("Ledger");
});

// #560 review: the subagent sheet whose older cursor herdr expired starts over, and offers no
// earlier page until a newest page brings a cursor.
test("the subagent sheet whose older cursor herdr expired hides Earlier messages", async () => {
 const reads: string[] = [];
 await openPage("chat", topicPage(), (_token: unknown, after: unknown, before: unknown, subagent: unknown) => {
  if (!subagent) return topicPage({ session_id: "s-sub", subagents: [{ id: "Scout", status: "running", started_ms: Date.now(), has_transcript: true }] });
  reads.push(`${after}|${before}`);
  if (before) throw new Error(EXPIRED);
  return topicPage({ session_id: "s-sub", before: "b1", entries: [reply("s1", "Looking")] });
 });
 openStatus(doc.body);
 withClass(doc.body, "chat-subagent-row")[0]!.click();
 await settle();
 const sheet = withClass(doc.body, "subagent-sheet")[0]!;
 const earlier = withClass(sheet, "chat-earlier")[0]!;
 expect(earlier.hidden).toBe(false);
 earlier.click();
 await settle();
 expect(reads).toEqual(["|", "|b1"]);
 expect(earlier.hidden).toBe(true);
});

// #805: a failed first read ends the subagent sheet's loading rows, as in the review sheet.
test("the subagent sheet whose first read fails shows the error alone", async () => {
 await openPage("chat", topicPage(), (_token: unknown, _after: unknown, _before: unknown, subagent: unknown) => {
  if (subagent) throw new Error("the host did not answer");
  return topicPage({ session_id: "s-sub", subagents: [{ id: "Scout", status: "running", started_ms: Date.now(), has_transcript: true }] });
 });
 openStatus(doc.body);
 withClass(doc.body, "chat-subagent-row")[0]!.click();
 const sheet = withClass(doc.body, "subagent-sheet")[0]!;
 expect(withClass(sheet, "sk-region")).toHaveLength(1);
 await settle();
 expect(sheet.text()).toContain("the host did not answer");
 expect(withClass(sheet, "sk-region")).toHaveLength(0);
});

/** The sleeping agent's strip: its phase and its button's label ("" without one). */
function sleepingStrip() {
 const strip = doc.body.all().find(n => n.dataset.testid === "sleeping-banner")!;
 return { phase: strip.dataset.phase, button: withClass(strip, "sleeping-wake-btn")[0]?.textContent ?? "" };
}
/** Go's board with the open agent asleep, and the last wake's error while Go keeps it. */
function asleepBoard(wakeError?: string) {
 page.interactionBoard({ machineID: "m1", session: "", board: { sections: [{ key: "idle", label: "Idle", rows: [{ id: "p1", hibernated: true, wakeError }] }] } } as unknown as Parameters<typeof page.interactionBoard>[0]);
}

// #1189: the board carries the last wake's error until the agent runs again.
test("Retry on an agent that failed to wake stays waking while the board repeats the old error", async () => {
 const wake = Promise.withResolvers<void>();
 await openPage("chat", topicPage(), topicPage(), { hibernated: true }, { "Desk.WakeAgent": () => wake.promise });
 asleepBoard("disk full");
 expect(sleepingStrip()).toEqual({ phase: "wake_failed", button: "Retry" });
 withClass(doc.body, "sleeping-wake-btn")[0]!.click();
 expect(sleepingStrip()).toEqual({ phase: "waking", button: "" });
 asleepBoard("disk full");
 expect(sleepingStrip()).toEqual({ phase: "waking", button: "" });
 // The retry failed with the same error: its own answer says so.
 wake.reject(new Error("disk full"));
 await settle();
 expect(sleepingStrip()).toEqual({ phase: "wake_failed", button: "Retry" });
});

// #1190: a message to a sleeping agent wakes it; one that didn't go out leaves nothing waking it.
test("a message that didn't go out to a sleeping agent brings its Wake button back", async () => {
 const send = async (text: string) => {
  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = text; input.dispatchEvent(new Event("input"));
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  const phase = sleepingStrip().phase;
  await settle();
  return phase;
 };
 let answer: Answer = () => { throw new Error("the machine is not reachable"); };
 await openPage("chat", topicPage(), topicPage(), { hibernated: true }, { "Desk.ChatPrompt": () => answer() });
 expect(await send("hello")).toBe("waking");
 expect(sleepingStrip()).toEqual({ phase: "sleeping", button: "Wake" });
 // After a failed wake: that failure is back, with its Retry.
 asleepBoard("disk full");
 expect(await send("hello again")).toBe("waking");
 expect(sleepingStrip()).toEqual({ phase: "wake_failed", button: "Retry" });
 // herdr's wait for the wake ran out while the agent still comes back: the wake goes on.
 answer = () => { throw new Error("herdr: pane_waking: the pane's agent is waking from hibernation; retry"); };
 await send("and again");
 expect(sleepingStrip()).toEqual({ phase: "waking", button: "" });
 expect(calls.filter(c => c.method === "Desk.WakeAgent")).toHaveLength(1);
});

test("an agent opened asleep shows its strip and Wake button", async () => {
 await openPage("chat", topicPage(), topicPage(), { hibernated: true });
 expect(withClass(doc.body, "sleeping-wake-btn").map(n => n.shown())).toEqual([true]);
});

// #1414: herdr waits 30 s per request for a wake that can take minutes; only another answer ends it.
test("a wake that outlasts herdr's wait stays waking until herdr says how it ended", async () => {
 const waits: PromiseWithResolvers<void>[] = [];
 await openPage("chat", topicPage(), topicPage(), { hibernated: true }, { "Desk.WakeAgent": () => { const wait = Promise.withResolvers<void>(); waits.push(wait); return wait.promise; } });
 withClass(doc.body, "sleeping-wake-btn")[0]!.click();
 await settle();
 const stillWaking = () => new Error("herdr: pane_waking: the pane's agent is waking from hibernation; retry");
 waits[0]!.reject(stillWaking());
 await settle();
 expect(sleepingStrip()).toEqual({ phase: "waking", button: "" });
 waits[1]!.reject(new Error("herdr: pane_wake_failed: disk full"));
 await settle();
 expect(sleepingStrip()).toEqual({ phase: "wake_failed", button: "Retry" });
 // The board says the agent runs: nothing asks again.
 withClass(doc.body, "sleeping-wake-btn")[0]!.click();
 await settle();
 page.interactionBoard({ machineID: "m1", session: "", board: { sections: [{ key: "idle", label: "Idle", rows: [{ id: "p1" }] }] } } as unknown as Parameters<typeof page.interactionBoard>[0]);
 waits[2]!.reject(stillWaking());
 await settle();
 expect(waits).toHaveLength(3);
});

test("a message the draft store refuses wakes nothing", async () => {
 await openPage("chat", topicPage(), topicPage(), { hibernated: true });
 const store = G.localStorage as { setItem: (k: string, v: string) => void }, setItem = store.setItem;
 try {
  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = "hello"; input.dispatchEvent(new Event("input"));
  store.setItem = () => { throw new Error("quota"); };
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();
 } finally { store.setItem = setItem; }
 expect(calls.some(c => c.method === "Desk.ChatPrompt")).toBe(false);
 expect(sleepingStrip()).toEqual({ phase: "sleeping", button: "Wake" });
});

// #560 review: the read that started over owns the restart. A newest page that failed leaves the
// next read starting over too, never resending the expired cursor, and the error it showed goes
// once a page lands. A poll Refresh took over reads nothing more when its cursor expires.
function statusText() { return doc.body.all().find(n => n.className === "interaction-status")!.textContent; }
const CHAT_POLL_DELAYS = new Set([CHAT_POLL_OWNER_MS, CHAT_POLL_CI_COLD_MS, CHAT_POLL_OWNER_ACTIVE_MS, CHAT_POLL_OWNER_IDLE_MS, CHAT_POLL_FAST_MS, CHAT_POLL_IDLE_MS]);
/** Runs body with the page's chat poll timer (chatPollDelay) held, never run by the clock:
 *  `poll()` runs the Inbox's next read now. */
async function withHeldPoll(body: (poll: () => Promise<void>) => Promise<void>) {
 const win = G.window as { setTimeout: (run: () => void, ms?: number) => unknown };
 const real = win.setTimeout;
 let held: (() => void) | null = null;
 win.setTimeout = (run, ms) => { if (ms === undefined || !CHAT_POLL_DELAYS.has(ms)) return real(run, ms); held = run; return 0; };
 try {
  await body(async () => { const run = held!; held = null; run(); await settle(); });
 } finally { win.setTimeout = real; }
}

// #582: a Refresh whose newest page failed leaves the chat to start over, but no newest-page read
// is in flight then: an older page whose cursor herdr expires afterwards reads the newest page at
// once, and the error goes when it lands, not at the next scheduled poll.
test("an older page that expires after a failed Refresh reads the newest page at once", async () => {
 const session = { session_id: "s582", before: "b1" };
 const older = Promise.withResolvers<string>();
 const reads: string[] = [];
 let down = false;
 await withHeldPoll(async () => {
  await openPage("chat", topicPage(), (_token: unknown, after: unknown, before: unknown) => {
   reads.push(`${after}|${before}`);
   if (before) return older.promise;
   if (down) throw new Error("herdr: unavailable: herdr is restarting");
   return topicPage({ ...session, entries: [reply("old", "Projected before the update")] });
  });
  // The top is in view as the chat lands: its older page is being read (checkTop).
  expect(reads.at(-1)).toBe("|b1");
  down = true; reads.length = 0;
  refreshButton().click();
  await settle();
  expect(reads).toEqual(["|"]);
  expect(statusText()).toStartWith("Chat: herdr: unavailable");
  down = false;
  older.reject(new Error(EXPIRED));
  await settle();
  expect([reads, statusText()]).toEqual([["|", "|"], ""]);
 });
});

// #582: a live read that started over (its after cursor expired) is reading the newest page; an
// older page whose cursor expires meanwhile leaves that read to land, reading no newest page of
// its own.
test("an older page that expires while a live read starts over reads no second newest page", async () => {
 const session = { session_id: "s582-over", before: "b1" };
 const older = Promise.withResolvers<string>(), newest = Promise.withResolvers<string>();
 const reads: string[] = [];
 let landed = false;
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), (_token: unknown, after: unknown, before: unknown) => {
   reads.push(`${after}|${before}`);
   if (before) return older.promise;
   if (after) return Promise.reject(new Error(EXPIRED));
   return landed ? newest.promise : topicPage({ ...session, entries: [reply("old", "Projected before the update")] });
  });
  // The top is in view as the chat lands: its older page is being read (checkTop).
  expect(reads.at(-1)).toBe("|b1");
  landed = true; reads.length = 0;
  // The next poll's after cursor expired: it starts over, and its newest page is held.
  await poll();
  expect(reads).toEqual(["a1|", "|"]);
  older.reject(new Error(EXPIRED));
  await settle();
  newest.resolve(topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] }));
  await settle();
  expect(reads).toEqual(["a1|", "|"]);
  expect(startedOver(inboxTranscript())).toEqual([true, false, false]);
 });
});

test("the Inbox whose newest page failed after an expired cursor reads its newest page again, then clears the error", async () => {
 const session = { session_id: "s-expired-failed" };
 await openPage("chat", topicPage(), topicPage({ ...session, entries: [reply("old", "Projected before the update")] }));
 page.closeInteraction();
 const reads: unknown[] = [];
 let down = true;
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), (_token: unknown, after: unknown) => {
   reads.push(after);
   if (after) throw new Error(EXPIRED);
   if (down) throw new Error("herdr: unavailable: herdr is restarting");
   return topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] });
  });
  expect(reads).toEqual(["a1", ""]);
  expect(statusText()).toStartWith("Chat: herdr: unavailable");
  down = false;
  await poll();
 });
 expect(reads).toEqual(["a1", "", ""]);
 expect(startedOver(inboxTranscript())).toEqual([true, false, false]);
 expect(statusText()).toBe("");
});

test("a topic whose newest page failed after an expired cursor reads its newest page again", async () => {
 const { transcript, token } = await openTopic(topicPage({ entries: [reply("old", "Projected before the update")] }));
 const reads: unknown[] = [];
 let down = true;
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown) => {
  reads.push(after);
  if (after) throw new Error(EXPIRED);
  if (down) throw new Error("herdr: unavailable: herdr is restarting");
  return topicPage({ after: "a2", entries: [reply("n1", "The newest page")] });
 };
 const changed = () => emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "idle", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
 changed();
 await settle();
 expect(reads).toEqual(["a1", ""]);
 down = false;
 changed();
 await settle();
 expect(reads).toEqual(["a1", "", ""]);
 expect(startedOver(transcript)).toEqual([true, false, false]);
});

test("a poll Refresh took over reads nothing more when herdr expires its cursor", async () => {
 const session = { session_id: "s-superseded" };
 await openPage("chat", topicPage(), topicPage({ ...session, entries: [reply("old", "Projected before the update")] }));
 page.closeInteraction();
 const reads: unknown[] = [];
 const waiting = Promise.withResolvers<string>();
 await openPage("chat", topicPage(), (_token: unknown, after: unknown) => {
  reads.push(after);
  return after ? waiting.promise : topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] });
 });
 refreshButton().click();
 await settle();
 expect(reads).toEqual(["a1", ""]);
 waiting.reject(new Error(EXPIRED));
 await settle();
 expect(reads).toEqual(["a1", ""]);
 expect(startedOver(inboxTranscript())).toEqual([true, false, false]);
});

test("an older page whose cursor herdr expired stops paging; the topic starts over from its newest page", async () => {
 const { chat, transcript } = await openTopic(topicPage({ before: "b1", entries: [reply("old", "Projected before the update")] }));
 const reads: string[] = [];
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  if (before) throw new Error(EXPIRED);
  return topicPage({ after: "a2", entries: [reply("n1", "The newest page")] });
 };
 withClass(chat, "chat-earlier")[0]!.click();
 await settle();
 expect(reads).toEqual(["|b1", "|"]);
 expect(startedOver(transcript)).toEqual([true, false, false]);
 expect(withClass(chat, "chat-earlier")[0]!.hidden).toBe(true);
});

// #560 review P3: after the older cursor expired, a newest page that failed leaves no cursor the
// topic can page with: Earlier messages is hidden however the topic draws, and its action (a
// click that reaches it anyway) reads nothing.
test("a topic whose newest page failed after an older cursor expired offers no Earlier messages", async () => {
 const { chat, token } = await openTopic(topicPage({ before: "b1", entries: [reply("old", "Projected before the update")] }));
 const reads: string[] = [];
 let pending = false;
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  if (pending) return new Promise(() => {});
  throw new Error(before ? EXPIRED : "herdr: unavailable: herdr is restarting");
 };
 const earlier = withClass(chat, "chat-earlier")[0]!;
 earlier.click();
 await settle();
 expect([reads, earlier.hidden]).toEqual([["|b1", "|"], true]);
 earlier.dispatchEvent(new Event("click"));
 await settle();
 expect(reads).toEqual(["|b1", "|"]);
 // The topic's state changes (it draws again) while its next newest-page read waits.
 pending = true;
 emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "working", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
 await settle();
 expect([reads, earlier.hidden]).toEqual([["|b1", "|", "|"], true]);
});

// #574 review P3: Earlier messages follows paging as it stops, not at the next draw: while the
// newest-page read that replaces an expired after cursor (or Refresh's) is held, it is hidden.
test("a topic hides Earlier messages as soon as its cursor stops being usable", async () => {
 const { chat, token } = await openTopic(topicPage({ before: "b1", entries: [reply("old", "Projected before the update")] }));
 const earlier = withClass(chat, "chat-earlier")[0]!;
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown) => after ? Promise.reject(new Error(EXPIRED)) : new Promise(() => {});
 emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "idle", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
 await settle();
 expect(earlier.hidden).toBe(true);

 page.closeInteraction();
 const reopened = await openTopic(topicPage({ before: "b1", entries: [reply("old", "Projected before the update")] }));
 answers["Desk.TopicTranscript"] = () => new Promise(() => {});
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(withClass(reopened.chat, "chat-earlier")[0]!.hidden).toBe(true);
});

// #579 review P3: an older page that lands after Refresh was pressed keeps the restart Refresh
// set: the topic's next read is its newest page, never the held after cursor.
test("a topic's older page that lands after Refresh leaves its next read starting over", async () => {
 const { chat } = await openTopic(topicPage({ before: "b1", entries: [reply("old", "Projected before the update")] }));
 const older = Promise.withResolvers<string>();
 const reads: string[] = [];
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  return before ? older.promise : topicPage({ after: "a2", entries: [reply("n1", "The newest page")] });
 };
 withClass(chat, "chat-earlier")[0]!.click();
 await settle();
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 older.resolve(topicPage({ before: "b0", entries: [reply("older", "Older still")] }));
 await settle();
 expect(reads).toEqual(["|b1", "|"]);
});

test("an older Inbox page whose cursor herdr expired stops paging; the Inbox starts over from its newest page", async () => {
 const session = { session_id: "s-older" };
 const reads: string[] = [];
 let expired = false;
 await openPage("chat", topicPage(), (_token: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  if (before) { expired = true; throw new Error(EXPIRED); }
  return expired ? topicPage({ ...session, after: "a2", entries: [reply("n1", "The newest page")] }) : topicPage({ ...session, before: "b1", entries: [reply("old", "Projected before the update")] });
 });
 // Rows that don't fill the view leave the top in view as the chat lands: it asks for the older
 // page at once (checkTop), whose cursor herdr expired.
 expect(reads.slice(-2)).toEqual(["|b1", "|"]);
 expect(startedOver(inboxTranscript())).toEqual([true, false, false]);
});

// #579 review P3: the Inbox's top follows its paging state as it changes: Refresh makes the held
// cursor unusable, so the Retry an older page's failure left goes at once, while Refresh's read
// is held, and a click that reaches it reads nothing.
test("Refresh hides the Inbox's Earlier messages Retry while its newest page is read", async () => {
 const session = { session_id: "s579", before: "b1" };
 const reads: string[] = [];
 let held = false;
 await openPage("chat", topicPage(), (_token: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  if (before) throw new Error("herdr: unavailable: herdr is restarting");
  return held && !after ? new Promise<string>(() => {}) : topicPage({ ...session, entries: [reply("old", "Projected before the update")] });
 });
 const top = withClass(inboxTranscript(), "chat-earlier")[0]!;
 expect([reads.at(-1), top.hidden, top.text()]).toEqual(["|b1", false, "Couldn't load earlier messages · Retry"]);
 const retry = top.all().find(n => n.tagName === "button")!;
 held = true; reads.length = 0;
 refreshButton().click();
 await settle();
 expect([reads, top.hidden]).toEqual([["|"], true]);
 retry.dispatchEvent(new Event("click"));
 await settle();
 expect(reads).toEqual(["|"]);
});

// #555: herdr may leave relay_entries off a fallback page and set it on a later page of the same
// session, or the other way. The chat whose handovers change representation starts over from its
// newest page (readLive(null), as for an expired cursor), the Inbox's and a topic's, both ways.
function handover(relays: boolean, direction: "to_topic" | "to_inbox") {
 const from = direction === "to_topic" ? "Inbox" : TOPIC.title;
 return relays
  ? relay("u1", from, direction, "Draft the intro.", direction === "to_inbox" ? TOPIC.topicID : undefined)
  : { kind: "user", id: "u1", ts_ms: Date.now() - 1000, text: `<irc>\nAsked by ${from} (\`Main\`):\n\nDraft the intro.` };
}
function handoverPage(relays: boolean, direction: "to_topic" | "to_inbox", over: Record<string, unknown> = {}) {
 return topicPage({ entries: [handover(relays, direction), { kind: "reply", id: "r1", ts_ms: Date.now() - 500, text: "On it." }], ...(relays ? { relay_entries: true } : {}), ...over });
}
for (const [name, first, then] of [["plain to relay", false, true], ["relay to plain", true, false]] as const) {
 const shown = (node: FakeElement) => [withClass(node, "relay").length, withClass(node, "user").length];
 test(`a topic whose handovers change ${name} starts over from its newest page`, async () => {
  const { transcript, token } = await openTopic(handoverPage(first, "to_topic"));
  expect(shown(transcript)).toEqual(first ? [1, 0] : [0, 1]);
  const reads: unknown[] = [];
  answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown) => {
   reads.push(after);
   return after ? topicPage({ resent: [], ...(then ? { relay_entries: true } : {}) }) : handoverPage(then, "to_topic");
  };
  emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "idle", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
   offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
  await settle();
  expect(reads).toEqual(["a1", ""]);
  expect(shown(transcript)).toEqual(then ? [1, 0] : [0, 1]);
 });

 test(`the Inbox whose handovers change ${name} starts over from its newest page`, async () => {
  // A session of its own: the Inbox remembers the agent's chat across openings.
  const session = { session_id: `s555-${name}` };
  await openPage("chat", topicPage(), handoverPage(first, "to_inbox", session));
  expect(shown(inboxTranscript())).toEqual(first ? [1, 0] : [0, 1]);
  page.closeInteraction();
  // Reopened, the Inbox reads on from the chat it remembers (its after cursor).
  const reads: unknown[] = [];
  await openPage("chat", topicPage(), (_token: unknown, after: unknown) => {
   reads.push(after);
   return after ? topicPage({ ...session, resent: [], ...(then ? { relay_entries: true } : {}) }) : handoverPage(then, "to_inbox", session);
  });
  expect(reads).toEqual(["a1", ""]);
  expect(shown(inboxTranscript())).toEqual(then ? [1, 0] : [0, 1]);
 });
}

// #566: a poll whose handovers changed representation starts the Inbox over from its newest page,
// as Refresh and an expired cursor do: the question still pending in the same session keeps its
// unsent answer, and a newest page that failed leaves the next poll starting over too, never
// resending the after cursor, its error gone once a page lands.
test("the Inbox whose handovers changed representation keeps an unsent answer to the question still pending", async () => {
 const session = { session_id: "s566", after: "a2", pending_ask: ASK };
 const reads: unknown[] = [];
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), handoverPage(false, "to_inbox", session), { askForm: true });
  answerAsk("Ledger");
  answers["Desk.ChatTranscript"] = (_token: unknown, after: unknown) => {
   reads.push(after);
   return after ? topicPage({ ...session, resent: [], relay_entries: true }) : handoverPage(true, "to_inbox", session);
  };
  await poll();
 });
 expect(reads).toEqual(["a2", ""]);
 expect(withClass(inboxTranscript(), "relay").length).toBe(1);
 expect(reviewed()).toBe("Ledger");
});

test("the Inbox whose newest page failed after its handovers changed reads its newest page again, then clears the error", async () => {
 const session = { session_id: "s566-failed" };
 const reads: unknown[] = [];
 let down = true;
 await withHeldPoll(async poll => {
  await openPage("chat", topicPage(), handoverPage(false, "to_inbox", session));
  answers["Desk.ChatTranscript"] = (_token: unknown, after: unknown) => {
   reads.push(after);
   if (after) return topicPage({ ...session, resent: [], relay_entries: true });
   if (down) throw new Error("herdr: unavailable: herdr is restarting");
   return handoverPage(true, "to_inbox", session);
  };
  await poll();
  expect(reads).toEqual(["a1", ""]);
  expect(statusText()).toStartWith("Chat: herdr: unavailable");
  down = false;
  await poll();
 });
 expect(reads).toEqual(["a1", "", ""]);
 expect(withClass(inboxTranscript(), "relay").length).toBe(1);
 expect(statusText()).toBe("");
});

// #555: an older page in the other representation than the topic's newest page is not merged
// above it; the topic starts over from its newest page.
test("a topic's older page that shows handovers otherwise is not merged", async () => {
 const newest = topicPage({ before: "b1", relay_entries: true, entries: [relay("u2", "Inbox", "to_topic", "Now this.")] });
 const { chat, transcript } = await openTopic(newest);
 const reads: string[] = [];
 answers["Desk.TopicTranscript"] = (_token: unknown, _topic: unknown, after: unknown, before: unknown) => {
  reads.push(`${after}|${before}`);
  return before ? topicPage({ entries: [handover(false, "to_topic")] }) : newest;
 };
 withClass(chat, "chat-earlier")[0]!.click();
 await settle();
 expect(reads).toEqual(["|b1", "|"]);
 expect([withClass(transcript, "relay").length, withClass(transcript, "user").length]).toEqual([1, 0]);
});

// #531: a saved desktop terminal's view (Desk.OpenTerminalView) carried topicSessions null, and the
// page threw on its length before the terminal mounted.
test("a saved terminal opens though its view carries no topic sessions", async () => {
 answers = {
  "Desk.OpenTerminalView": (_target: unknown, token: unknown) => ({ token, paneID: "p9", name: "Build logs", heading: "Build logs", group: "terminal", status: "Terminal", guest: false, guestGram: false, plainTerminal: true, askForm: false, topicSessions: null }),
  "Desk.PaneMuted": () => false,
 };
 await page.selectInteraction(target, undefined, true);
 await settle();
 expect(doc.body.text()).not.toContain("topicSessions");
 // The terminal's surface went up: its key bar is drawn (the fake DOM can't run xterm itself).
 expect(withClass(doc.body, "terminal-key-scroll").length).toBe(1);
});

/** Two topics listed for the open page: Board pack (t1) and Beta (t2), both idle; Organise shows
 *  where `served` (the agent serves suggestions); `proposals` titles one proposal each. */
function twoTopics(token: string, served = false, proposals: string[] = []) {
 const ms = Date.now() - 60_000;
 const info = (topic_id: string, title: string) => ({ topic_id, title, state: "idle", turns: 1, queued: 0, created_unix_ms: ms, last_activity_unix_ms: ms });
 const suggestions = proposals.map((title, i) => ({ suggestion_id: `s${i + 1}`, title, reason: "", message_ids: ["m1"], created_unix_ms: ms }));
 emit("topics:changed", { token, topics: [info("t1", TOPIC.title), info("t2", "Beta")], offered: true, loaded: true, suggestions, suggestionsServed: served || proposals.length > 0, requestedMs: Date.now() });
}
/** Opens a topic from the list; the narrow page brings the list back first (the header's Topics). */
async function openRow(title: string) {
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-list-open"))?.click();
 await settle();
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-row") && n.text().includes(title))!.click();
 await settle();
}
const type = (input: FakeElement, text: string) => { input.value = text; input.dispatchEvent(new Event("input")); };

// #1389: every topics update drew the rows of all the topics kept open, up to 16, for one on screen.
test("a topics update draws the topic on screen; one kept open draws its change when it is back", async () => {
 const { chat, transcript, token } = await openTopic();
 twoTopics(token);
 await openRow("Beta");
 const ms = Date.now() - 60_000;
 const info = (topic_id: string, title: string) => ({ topic_id, title, state: "running", turns: 1, queued: 0, created_unix_ms: ms, last_activity_unix_ms: ms });
 emit("topics:changed", { token, topics: [info("t1", TOPIC.title), info("t2", "Beta")], offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
 const beta = doc.body.all().find(n => n.className === "topic-chat")!;
 expect(beta).not.toBe(chat);
 expect(withClass(beta, "chat-working")).toHaveLength(1);
 expect(withClass(transcript, "chat-working")).toHaveLength(0);
 // Shown at once on the way back, before its conversation is read.
 answers["Desk.TopicTranscript"] = () => new Promise(() => {});
 await openRow(TOPIC.title);
 expect(doc.body.contains(chat)).toBe(true);
 expect(withClass(transcript, "chat-working")).toHaveLength(1);
});

// #1728: .80 stopped the timer once no running job was on the page. A topic opened again puts its rows
// back without drawing them, so nothing started it again and the time stood still.
test("a running job's time goes on after its topic is left and opened again", async () => {
 const now = Date.now(), minute = 60_000, ticks = new Set<() => void>(), real = { set: window.setInterval, clear: window.clearInterval };
 window.setInterval = ((run: () => void, ms: number) => ms === 15_000 ? (ticks.add(run), run) : real.set(run, ms)) as unknown as typeof window.setInterval;
 window.clearInterval = ((id: unknown) => { if (!ticks.delete(id as () => void)) real.clear(id as number); }) as typeof window.clearInterval;
 const tick = () => { for (const run of [...ticks]) run(); };
 try {
  const command = "/usr/local/bin/fleet-job auto -- bun test";
  const { transcript, token } = await openTopic(topicPage({ working: { intent: "Waiting for the tests" }, entries: [
   { kind: "step", id: "s1", ts_ms: now - 6 * minute, tool: "bash", intent: "Running all tests", status: "ok", detail: command },
   { kind: "note", id: "n1", ts_ms: now - 5 * minute, source: "other", title: `Background job fleet-job-7 (( ${command}…`, body: "40 of 300 passed" },
  ] }));
  const since = () => withClass(transcript, "chat-timeline-since").map(n => n.text());
  expect(since()).toEqual(["running for 6 min"]);
  twoTopics(token);
  answers["Desk.TopicTranscript"] = () => new Promise(() => {});
  await openRow("Beta");
  tick();
  await openRow(TOPIC.title);
  setSystemTime(new Date(now + 4 * minute));
  tick();
  expect(since()).toEqual(["running for 10 min"]);
 } finally { setSystemTime(); window.setInterval = real.set; window.clearInterval = real.clear; }
});

// #532: with Board pack's send (a file and its caption) out, the owner opens Beta and types the same
// caption. The send's reply clears the caption from Board pack's draft, not Beta's, and its receipt
// is Board pack's, not shown under Beta.
test("a send with a file settles against the topic it was sent to, not the one on screen", async () => {
 const { input, token } = await openTopic();
 twoTopics(token);
 await settle();
 emit("pane:attachments", { token, files: [file("deck.pdf")], note: "" });
 type(input!, "Same caption");
 let reply: (value: unknown) => void = () => {};
 answers["Desk.TopicsSend"] = () => new Promise(resolve => { reply = resolve; });
 input!.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsSend").map(c => c.args.slice(1))).toEqual([["t1", "Same caption"]]);
 await openRow("Beta");
 const beta = doc.body.all().find(n => n.className === "topic-chat")!;
 expect(beta.text()).toContain("Beta");
 type(input!, "Same caption");
 reply({ mode: "queued", delivery: "sent" });
 await settle();
 expect(input!.value).toBe("Same caption");
 expect(beta.text()).not.toContain("Queued");
 // Board pack's draft lost the caption that went out.
 await openRow(TOPIC.title);
 expect(input!.value).toBe("");
});

/** Board pack's send with a file and its caption, out and unanswered. `reopen` opens Beta and then
 *  Board pack again, then herdr's reply (answer) comes; it returns the reopened topic's composer
 *  note. Whatever runs between the two steps happens while the send is out. */
async function startSend() {
 const { input, token } = await openTopic();
 twoTopics(token);
 await settle();
 emit("pane:attachments", { token, files: [file("deck.pdf")], note: "" });
 type(input!, "Same caption");
 const reply = Promise.withResolvers<unknown>();
 answers["Desk.TopicsSend"] = () => reply.promise;
 input!.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 const reopen = async (answer: unknown) => {
  await openRow("Beta");
  await openRow(TOPIC.title);
  reply.resolve(answer);
  await settle();
  return () => chatNote("topic-send-note");
 };
 return { input: input!, token, reopen };
}

/** The open conversation's line of that exact class: "topic-send-note" (the composer's) or
 *  "topic-send-note topic-action-note" (Close or Reopen's). */
function chatNote(className: string) {
 return doc.body.all().find(n => n.className === "topic-chat")!.all().find(n => n.className === className)!;
}

/** Close or Reopen (item) of Board pack, from the open topic's ••• menu (chat) or its row's menu in
 *  the list (row); herdr answers when `answer` settles. */
async function askLifecycle(item: "Close" | "Reopen", answer: Promise<void>, from: "chat" | "row" = "chat") {
 answers["Desk.GramMenu"] = () => true;
 answers[`Desk.Topics${item}`] = () => answer;
 if (from === "chat") doc.body.all().find(n => n.tagName === "button" && n.className === "topic-actions")!.click();
 else {
  // The narrow page brings the list back first (the header's Topics).
  doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-list-open"))?.click();
  await settle();
  const row = doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-row") && n.text().includes(TOPIC.title))!;
  row.dispatchEvent(new Event("contextmenu"));
 }
 await settle();
 const menu = calls.filter(c => c.method === "Desk.GramMenu").at(-1)!;
 expect(menu.args[1]).toEqual(from === "chat" ? [item] : ["Rename…", item]);
 emit("gram:menu", { id: menu.args[0], item });
 await settle();
 expect(calls.filter(c => c.method === `Desk.Topics${item}`).at(-1)?.args[1]).toBe(TOPIC.topicID);
}

// #539 review (P2): a send that settled after its topic was left and opened again wrote its notice
// into the conversation it was sent from, gone by then. The pane keeps each topic's latest notice:
// the reopened topic shows it, Beta doesn't, and it is still there when the topic opens again.
test("a refused send's reason shows in its topic opened again before the reply, the caption kept", async () => {
 const { input, reopen } = await startSend();
 const note = await reopen({ delivery: "refused", problem: "The agent is busy with another topic." });
 expect([note().hidden, note().text(), input.value]).toEqual([false, "The agent is busy with another topic.", "Same caption"]);
 await openRow("Beta");
 expect(note().hidden).toBe(true);
 await openRow(TOPIC.title);
 expect([note().hidden, note().text()]).toEqual([false, "The agent is busy with another topic."]);
});

test("an unconfirmed send's warning shows in its topic opened again before the reply, the caption gone", async () => {
 const { input, reopen } = await startSend();
 const note = await reopen({ delivery: "unconfirmed" });
 expect([note().hidden, note().text(), input.value]).toEqual([false, "Couldn't confirm delivery. Check the topic before sending again.", ""]);
});

// #539 post-merge review (P3): a Close asked in Board pack whose answer came after the topic was
// left and opened again, and after the send's warning showed there, cleared that warning. Close and
// Reopen answer on their own line, which never clears a send's notice.
test("a Close answered late leaves the send's warning in the topic opened again", async () => {
 const close = Promise.withResolvers<void>();
 const { reopen } = await startSend();
 await askLifecycle("Close", close.promise);
 const note = await reopen({ delivery: "unconfirmed" });
 const warning = "Couldn't confirm delivery. Check the topic before sending again.";
 expect([note().hidden, note().text()]).toEqual([false, warning]);
 close.resolve();
 await settle();
 expect([note().hidden, note().text(), chatNote("topic-send-note topic-action-note").hidden]).toEqual([false, warning, true]);
});

// #544 review (P3): a Close refused after its topic was left and opened again wrote the refusal
// into the conversation it was asked from, gone by then, so the topic stayed open unexplained. The
// pane keeps Close and Reopen's answer by topic, in a slot of its own beside the send's notice.
test("a Close refused after the topic opened again shows its reason there, the send's warning kept", async () => {
 const close = Promise.withResolvers<void>();
 const { reopen } = await startSend();
 await askLifecycle("Close", close.promise);
 const note = await reopen({ delivery: "unconfirmed" });
 close.reject(new Error("The topic has a turn running."));
 await settle();
 const action = chatNote("topic-send-note topic-action-note");
 expect([action.hidden, action.text(), note().hidden, note().text()])
  .toEqual([false, "The topic has a turn running.", false, "Couldn't confirm delivery. Check the topic before sending again."]);
 await openRow("Beta");
 expect(chatNote("topic-send-note topic-action-note").hidden).toBe(true);
 await openRow(TOPIC.title);
 expect(chatNote("topic-send-note topic-action-note").text()).toBe("The topic has a turn running.");
 // A Close that goes through clears its refusal and nothing else.
 await askLifecycle("Close", Promise.resolve());
 expect([chatNote("topic-send-note topic-action-note").hidden, note().hidden, note().text()])
  .toEqual([true, false, "Couldn't confirm delivery. Check the topic before sending again."]);
});

// #546 review (P3): an older Close's refusal that came back after a newer Close went through wrote
// itself under the closed topic. The newest Close or Reopen per topic owns the topic's notice.
test("an older Close refused after a newer one went through writes nothing", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await settle();
 const first = Promise.withResolvers<void>();
 await askLifecycle("Close", first.promise);
 await openRow("Beta");
 await openRow(TOPIC.title);
 await askLifecycle("Close", Promise.resolve());
 first.reject(new Error("The topic has a turn running."));
 await settle();
 expect(chatNote("topic-send-note topic-action-note").hidden).toBe(true);
});

// #546 review (P3): a Reopen that went through from the topic's row menu left the conversation's
// older refusal on screen. Both menus go through one Close/Reopen per topic: either one's success
// clears the topic's lifecycle notice, and the send's warning stays.
test("a Reopen from the row menu clears the conversation's refusal, the send's warning kept", async () => {
 const { token, reopen } = await startSend();
 const note = await reopen({ delivery: "unconfirmed" });
 listed(token, "closed", false);
 await settle();
 const refused = Promise.withResolvers<void>();
 await askLifecycle("Reopen", refused.promise);
 refused.reject(new Error("herdr couldn't reopen the topic."));
 await settle();
 expect(chatNote("topic-send-note topic-action-note").text()).toBe("herdr couldn't reopen the topic.");
 await askLifecycle("Reopen", Promise.resolve(), "row");
 await openRow(TOPIC.title);
 expect([chatNote("topic-send-note topic-action-note").hidden, note().hidden, note().text()])
  .toEqual([true, false, "Couldn't confirm delivery. Check the topic before sending again."]);
});

/** The notice over the topic list (TopicsPane.drawNotice). */
const listNotice = () => doc.body.all().find(n => n.className === "topics-problem")!;

// #549 review (P3): Shift+F10 → Close on a focused row redrew the whole list while the Close was
// out, so the row lost the keyboard focus. Only the notice over the list changes.
test("a Close from a focused row's keyboard menu keeps the row and its focus", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await settle();
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-list-open"))?.click();
 await settle();
 const row = doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-row") && n.text().includes(TOPIC.title))!;
 row.focus();
 const close = Promise.withResolvers<void>();
 answers["Desk.GramMenu"] = () => true;
 answers["Desk.TopicsClose"] = () => close.promise;
 row.dispatchEvent(Object.assign(new Event("keydown"), { key: "F10", shiftKey: true }));
 await settle();
 const menu = calls.filter(c => c.method === "Desk.GramMenu").at(-1)!;
 expect(menu.args[1]).toEqual(["Rename…", "Close"]);
 emit("gram:menu", { id: menu.args[0], item: "Close" });
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsClose").map(c => c.args[1])).toEqual([TOPIC.topicID]);
 expect([row.isConnected, doc.activeElement === row]).toEqual([true, true]);
 close.reject(new Error("The topic has a turn running."));
 await settle();
 expect([row.isConnected, doc.activeElement === row, listNotice().hidden, listNotice().text()]).toEqual([true, true, false, "The topic has a turn running."]);
});

// #549 review (P3): after a row's Close was refused, Organise that went through still showed the
// refusal over the list instead of when Organise starts. The newest list action owns the list's
// notice; the refusal stays in the topic's conversation.
test("Organise replaces a row's Close refusal over the list; the topic still shows it", async () => {
 const { token } = await openTopic();
 twoTopics(token, true);
 await settle();
 const close = Promise.withResolvers<void>();
 await askLifecycle("Close", close.promise, "row");
 close.reject(new Error("The topic has a turn running."));
 await settle();
 expect(listNotice().text()).toBe("The topic has a turn running.");
 answers["Desk.TopicsOrganise"] = () => true;
 labelled("Organise topics").click();
 await settle();
 expect([listNotice().hidden, listNotice().text()]).toEqual([false, "Organise starts when the agent's current turn ends."]);
 await openRow(TOPIC.title);
 expect(chatNote("topic-send-note topic-action-note").text()).toBe("The topic has a turn running.");
});

/** Board pack open on a wide page, the list beside it; `proposals` as twoTopics'. */
async function wideTopic(proposals: string[] = []) {
 const { token } = await openTopic();
 twoTopics(token, false, proposals);
 await settle();
 await settle();
 return token;
}

/** Chooses item in Board pack's row menu in the list. */
async function fromRow(item: string) {
 answers["Desk.GramMenu"] = () => true;
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-row") && n.text().includes(TOPIC.title))!.dispatchEvent(new Event("contextmenu"));
 await settle();
 const menu = calls.filter(c => c.method === "Desk.GramMenu").at(-1)!;
 expect(menu.args[1]).toContain(item);
 emit("gram:menu", { id: menu.args[0], item });
 await settle();
}

// #550 review (P3): a list action's answer wrote the notice over the list whatever came after it:
// a Rename that went through late erased a newer Close's refusal. Each list action owns the notice
// from its start; an older one's answer leaves it alone.
test("a Rename that goes through late leaves a newer Close refusal over the list", async () => {
 await wideTopic();
 const renamed = Promise.withResolvers<void>();
 answers["Desk.TopicsRename"] = () => renamed.promise;
 await fromRow("Rename…");
 const field = doc.body.all().find(n => n.className.includes("topic-rename-field"))!;
 type(field, "Board pack 2");
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-rename-save"))!.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsRename").map(c => c.args[2])).toEqual(["Board pack 2"]);
 const close = Promise.withResolvers<void>();
 answers["Desk.TopicsClose"] = () => close.promise;
 await fromRow("Close");
 close.reject(new Error("The topic has a turn running."));
 await settle();
 expect(listNotice().text()).toBe("The topic has a turn running.");
 renamed.resolve();
 await settle();
 expect([listNotice().hidden, listNotice().text()]).toEqual([false, "The topic has a turn running."]);
});

// topics-new D "Draft in the pane" (owner pick 2026-12-02): New topic is a draft row and the pane,
// no sheet; Rename edits the row.
const key = (k: string, more: Record<string, unknown> = {}) => Object.assign(new Event("keydown", { cancelable: true }), { key: k, ...more });
const draftPane = () => doc.body.all().find(n => n.className === "topic-draft");
const draftRow = () => doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-draft-row"));
const inDraft = (cls: string) => draftPane()!.all().find(n => n.className.split(" ").includes(cls))!;
async function newTopic() {
 labelled("New topic").click();
 await settle();
}

test("New topic drafts in the pane: its row leads the list, and Start waits for a title and a message", async () => {
 await wideTopic();
 await newTopic();
 expect(draftPane()?.connected()).toBe(true);
 expect(doc.body.all().some(n => n.className === "topic-chat" && n.connected())).toBe(false);
 expect(doc.body.all().some(n => n.tagName === "dialog" && n.open)).toBe(false);
 const row = draftRow()!;
 expect([row.text(), row.getAttribute("aria-current")]).toEqual(["New topicDraft", "true"]);
 expect(doc.activeElement).toBe(inDraft("topic-draft-title"));
 const start = inDraft("topic-draft-start");
 expect(start.disabled).toBe(true);
 type(inDraft("topic-draft-title"), "Q4 board pack");
 expect(row.text()).toBe("Q4 board packDraft");
 expect(start.disabled).toBe(true);
 inDraft("topic-draft-title").dispatchEvent(key("Enter"));
 expect(doc.activeElement).toBe(inDraft("topic-draft-input"));
 type(inDraft("topic-draft-input"), "Draft the pack");
 expect(start.disabled).toBe(false);
 answers["Desk.TopicsNew"] = () => "t9";
 inDraft("topic-draft-input").dispatchEvent(key("Enter", { metaKey: true }));
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsNew").map(c => c.args.slice(1))).toEqual([["Q4 board pack", "Draft the pack"]]);
 expect(draftPane()).toBeUndefined();
 expect(draftRow()).toBeUndefined();
 const opened = doc.body.all().find(n => n.tagName === "button" && n.dataset.topic === "t9")!;
 expect([opened.text().includes("Q4 board pack"), opened.getAttribute("aria-current")]).toEqual([true, "true"]);
});

test("a refused Start keeps the draft and shows why above its composer", async () => {
 await wideTopic();
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 type(inDraft("topic-draft-input"), "x".repeat(33 * 1024));
 inDraft("topic-draft-start").click();
 await settle();
 expect(calls.some(c => c.method === "Desk.TopicsNew")).toBe(false);
 expect([inDraft("topic-draft-problem").hidden, inDraft("topic-draft-problem").text()]).toEqual([false, "Messages are limited to 32 KB. Send it in parts."]);
 const started = Promise.withResolvers<string>();
 answers["Desk.TopicsNew"] = () => started.promise;
 type(inDraft("topic-draft-input"), "Draft the pack");
 inDraft("topic-draft-start").click();
 await settle();
 expect([inDraft("topic-draft-problem").hidden, inDraft("topic-draft-start").text(), inDraft("topic-draft-start").getAttribute("aria-busy")]).toEqual([true, "Starting…", "true"]);
 started.reject(new Error("Topic limit reached (12 active topics). Close an older topic first."));
 await settle();
 expect([inDraft("topic-draft-problem").hidden, inDraft("topic-draft-problem").text()]).toEqual([false, "Topic limit reached (12 active topics). Close an older topic first."]);
 expect([inDraft("topic-draft-start").text(), inDraft("topic-draft-start").disabled]).toEqual(["Start", false]);
 expect(inDraft("topic-draft-title").value).toBe("Q4 board pack");
});

test("Esc discards an empty draft at once and asks before discarding one with a title", async () => {
 await wideTopic();
 await newTopic();
 draftPane()!.dispatchEvent(key("Escape"));
 await settle();
 expect([draftPane(), draftRow()]).toEqual([undefined, undefined]);
 expect(doc.body.all().some(n => n.tagName === "dialog")).toBe(false);
 expect([topicsContent().hidden, inboxRow().getAttribute("aria-current")]).toEqual([true, "true"]);
 expect(doc.activeElement).toBe(labelled("New topic"));
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 draftPane()!.dispatchEvent(key("Escape"));
 await settle();
 const ask = () => doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
 expect(ask().text()).toContain("Discard this draft?");
 ask().all().find(n => n.tagName === "button" && n.text() === "Cancel")!.click();
 await settle();
 expect(inDraft("topic-draft-title").value).toBe("Q4 board pack");
 inDraft("topic-draft-close").click();
 await settle();
 ask().all().find(n => n.tagName === "button" && n.text() === "Discard")!.click();
 await settle();
 expect([draftPane(), draftRow()]).toEqual([undefined, undefined]);
});

test("opening another topic keeps the draft's row, and the row brings the draft back as it was", async () => {
 await wideTopic();
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 await openRow("Beta");
 expect(draftPane()).toBeUndefined();
 expect([draftRow()?.connected(), draftRow()?.getAttribute("aria-current")]).toEqual([true, null]);
 draftRow()!.click();
 await settle();
 expect([draftPane()?.connected(), inDraft("topic-draft-title").value, draftRow()?.getAttribute("aria-current")]).toEqual([true, "Q4 board pack", "true"]);
 expect(doc.activeElement).toBe(inDraft("topic-draft-input"));
});

test("the draft shows beside the open sidebar; discarding it brings the Inbox chat back", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await openRow("Beta");
 await newTopic();
 expect([sidebar().dataset.open, topicsContent().hidden, draftPane()?.shown(), inDraft("topic-list-open").shown()]).toEqual(["true", false, true, false]);
 inDraft("topic-draft-close").click();
 await settle();
 expect([sidebar().dataset.open, topicsContent().hidden, draftPane(), inboxRow().getAttribute("aria-current")]).toEqual(["true", true, undefined, "true"]);
});

test("Rename edits the title in its row: Save waits for a change, Esc leaves it as it was", async () => {
 await wideTopic();
 await fromRow("Rename…");
 expect(doc.body.all().some(n => n.tagName === "dialog" && n.open)).toBe(false);
 const field = doc.body.all().find(n => n.className.includes("topic-rename-field"))!;
 const save = doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-rename-save"))!;
 expect([field.value, doc.activeElement === field, save.disabled]).toEqual([TOPIC.title, true, true]);
 type(field, " Board pack ");
 expect(save.disabled).toBe(true);
 type(field, "Board pack 2");
 expect(save.disabled).toBe(false);
 // Esc in the field bubbles to the editor, which handles it (the fake DOM doesn't bubble).
 field.parent!.dispatchEvent(key("Escape"));
 await settle();
 expect(field.connected()).toBe(false);
 expect(calls.some(c => c.method === "Desk.TopicsRename")).toBe(false);
 expect(doc.activeElement?.dataset.topic).toBe("t1");
 answers["Desk.TopicsRename"] = () => undefined;
 await fromRow("Rename…");
 const again = doc.body.all().find(n => n.className.includes("topic-rename-field"))!;
 type(again, "Board pack 2");
 again.dispatchEvent(key("Enter"));
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsRename").map(c => c.args.slice(1))).toEqual([["t1", "Board pack 2"]]);
});

// #837 post-merge review: what the draft and the rename row keep across Start, live updates and
// redraws (refs #861–#866).
/** Board pack and Beta as the list publishes them, with each one's newest step by id. */
function withActivity(token: string, activity: Record<string, string> = {}) {
 const ms = Date.now() - 60_000;
 const info = (topic_id: string, title: string) => ({ topic_id, title, state: "idle", turns: 1, queued: 0, created_unix_ms: ms, last_activity_unix_ms: ms, last_activity: activity[topic_id] });
 emit("topics:changed", { token, topics: [info("t1", TOPIC.title), info("t2", "Beta")], offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
}
const topicRow = (id: string) => doc.body.all().find(n => n.tagName === "button" && n.dataset.topic === id);
const searchField = () => doc.body.all().find(n => n.className === "topics-search")!;
const renameField = () => doc.body.all().find(n => n.className.includes("topic-rename-field"));

test("while Start is out the draft's title and message are read-only and it can't be discarded", async () => {
 await wideTopic();
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 type(inDraft("topic-draft-input"), "Draft the pack");
 const started = Promise.withResolvers<string>();
 answers["Desk.TopicsNew"] = () => started.promise;
 inDraft("topic-draft-start").click();
 await settle();
 expect([inDraft("topic-draft-title").readOnly, inDraft("topic-draft-input").readOnly, inDraft("topic-draft-close").disabled]).toEqual([true, true, true]);
 draftPane()!.dispatchEvent(key("Escape"));
 await settle();
 expect([doc.body.all().some(n => n.tagName === "dialog" && n.open), draftPane()?.connected()]).toEqual([false, true]);
 started.reject(new Error("Topic limit reached (12 active topics). Close an older topic first."));
 await settle();
 expect([inDraft("topic-draft-title").readOnly, inDraft("topic-draft-input").readOnly, inDraft("topic-draft-close").disabled]).toEqual([false, false, false]);
});

test("a Start that comes back after another topic was chosen lists the new topic and leaves the screen", async () => {
 await wideTopic();
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 type(inDraft("topic-draft-input"), "Draft the pack");
 const started = Promise.withResolvers<string>();
 answers["Desk.TopicsNew"] = () => started.promise;
 inDraft("topic-draft-start").click();
 await settle();
 await openRow("Beta");
 started.resolve("t9");
 await settle();
 expect([topicRow("t2")?.getAttribute("aria-current"), topicRow("t9")?.connected(), topicRow("t9")?.getAttribute("aria-current"), draftRow()]).toEqual(["true", true, null, undefined]);
});

test("with the sidebar closed the draft's Topics opens it and keeps the draft, Start or not", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await openRow("Beta");
 await newTopic();
 // The sidebar's own Hide closes it: the draft then offers Topics.
 labelled("Hide topics").click();
 await settle();
 expect([sidebar().dataset.open, inDraft("topic-list-open").shown()]).toEqual(["false", true]);
 type(inDraft("topic-draft-title"), "Q4 board pack");
 inDraft("topic-list-open").click();
 await settle();
 expect([sidebar().dataset.open, draftPane()?.connected(), inDraft("topic-draft-title").value, inDraft("topic-list-open").shown(), draftRow()?.connected()]).toEqual(["true", true, "Q4 board pack", false, true]);
 // Start out, then the Inbox row: the reply lists the topic and leaves the draft's screen.
 type(inDraft("topic-draft-input"), "Draft the pack");
 const started = Promise.withResolvers<string>();
 answers["Desk.TopicsNew"] = () => started.promise;
 inDraft("topic-draft-start").click();
 await settle();
 inboxRow().click();
 await settle();
 started.resolve("t9");
 await settle();
 expect([topicRow("t9")?.connected(), draftRow(), doc.body.all().some(n => n.className === "topic-chat" && n.connected())]).toEqual([true, undefined, false]);
});

test("draft search membership follows the title as it is typed", async () => {
 await wideTopic();
 await newTopic();
 type(searchField(), "Board");
 expect(draftRow()).toBeUndefined();
 type(inDraft("topic-draft-title"), "Board draft");
 expect(draftRow()?.connected()).toBe(true);
 type(inDraft("topic-draft-title"), "Unrelated");
 expect(draftRow()).toBeUndefined();
});

test("a live update keeps an unsaved rename whose topic no longer matches the search", async () => {
 const token = await wideTopic();
 withActivity(token, { t1: "Drafting the intro" });
 await settle();
 type(searchField(), "drafting");
 expect([topicRow("t1")?.connected(), topicRow("t2")]).toEqual([true, undefined]);
 await fromRow("Rename…");
 const field = renameField()!;
 type(field, "Board pack 2");
 withActivity(token, { t1: "Reviewing figures" });
 await settle();
 expect([renameField(), field.connected(), field.value]).toEqual([field, true, "Board pack 2"]);
 type(searchField(), "");
 expect([renameField(), field.value, topicRow("t2")?.connected()]).toEqual([field, "Board pack 2", true]);
});

test("a redraw keeps each topic's row and the rename field, and waits while an IME composes", async () => {
 const token = await wideTopic();
 await fromRow("Rename…");
 const field = renameField()!;
 const editor = field.parent!;
 const inserted = editor.inserted;
 const beta = topicRow("t2")!;
 type(field, "日本");
 withActivity(token, { t2: "Checking numbers" });
 await settle();
 // Beta's row is the same node, drawn again in place; the field is neither moved nor left.
 expect([topicRow("t2") === beta, beta.text().includes("Checking numbers"), editor.inserted, field.connected(), doc.activeElement === field]).toEqual([true, true, inserted, true, true]);
 field.dispatchEvent(new Event("compositionstart"));
 withActivity(token, { t2: "Reading the deck" });
 await settle();
 expect(beta.text().includes("Reading the deck")).toBe(false);
 type(field, "日本語");
 field.dispatchEvent(new Event("compositionend"));
 // The redraw it owes comes in a later task, not inside the event.
 expect(beta.text().includes("Reading the deck")).toBe(false);
 await nextTask();
 expect([topicRow("t2") === beta, beta.text().includes("Reading the deck"), editor.inserted, field.value, doc.activeElement === field]).toEqual([true, true, inserted, "日本語", true]);
});

// #869 post-merge review (P1): ending a composition redrew the list between a right click's press
// and its menu, so the menu was for the row then under the pointer, and Close closed that topic.
/** Board pack, Beta and Gamma, in the list's order (Go's), each with its newest step by id. */
function threeTopics(token: string, order: string[], activity: Record<string, string> = {}) {
 const ms = Date.now() - 60_000;
 const titles: Record<string, string> = { t1: TOPIC.title, t2: "Beta", t3: "Gamma" };
 const topics = order.map(id => ({ topic_id: id, title: titles[id], state: "idle", turns: 1, queued: 0, created_unix_ms: ms, last_activity_unix_ms: ms, last_activity: activity[id] }));
 emit("topics:changed", { token, topics, offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
}
const topicList = () => doc.body.all().find(n => n.className === "topics-list")!;
const listedIDs = () => topicList().children.filter(n => n.dataset.topic).map(n => n.dataset.topic);
/** Lets the page's redraw put off to a later task run: it waits with setTimeout (a macrotask, so
 *  a press's click and menu go first), which settle's immediates don't reach; a timer set after
 *  the page's fires after it. */
function nextTask() {
 const { promise, resolve } = Promise.withResolvers<void>();
 setTimeout(resolve, 1);
 return promise;
}
/** A pointer's event as a browser sends it, bubbling: the mouse is pointer 1, its primary button
 *  0 and its secondary 2. */
const pointer = (type: string, button = 0, pointerId = 1) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), { pointerId, button });

test("a right click's menu is the pressed row's though the composition's end would redraw the list under it", async () => {
 const token = await wideTopic();
 threeTopics(token, ["t1", "t2", "t3"]);
 await settle();
 await fromRow("Rename…");
 const field = renameField()!;
 field.dispatchEvent(new Event("compositionstart"));
 type(field, "日本");
 // A live update swaps Beta and Gamma while the IME composes: the list waits.
 threeTopics(token, ["t1", "t3", "t2"]);
 await settle();
 expect(listedIDs()).toEqual(["t2", "t3"]);
 const at = topicList().children.indexOf(topicRow("t2")!);
 // The pointer presses Beta, the composition ends with the press (as Chromium ends it), and the
 // menu is asked of whatever row is under the pointer then.
 topicRow("t2")!.dispatchEvent(pointer("pointerdown", 2));
 field.dispatchEvent(new Event("compositionend"));
 field.dispatchEvent(new Event("blur"));
 await nextTask();
 answers["Desk.GramMenu"] = () => true;
 answers["Desk.TopicsClose"] = () => undefined;
 topicList().children[at]!.dispatchEvent(new Event("contextmenu", { cancelable: true }));
 await settle();
 const menu = calls.filter(c => c.method === "Desk.GramMenu").at(-1)!;
 emit("gram:menu", { id: menu.args[0], item: "Close" });
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsClose").map(c => c.args[1])).toEqual(["t2"]);
 // The gesture over, the list takes the update.
 topicRow("t2")!.dispatchEvent(pointer("pointerup", 2));
 await nextTask();
 expect(listedIDs()).toEqual(["t3", "t2"]);
});

test("a right press's menu is the row it landed on, whatever row the menu is asked of", async () => {
 const token = await wideTopic();
 threeTopics(token, ["t1", "t2", "t3"]);
 await settle();
 answers["Desk.GramMenu"] = () => true;
 topicRow("t2")!.dispatchEvent(pointer("pointerdown", 2));
 topicRow("t3")!.dispatchEvent(new Event("contextmenu", { cancelable: true }));
 // The native menu answers in a later task, after the press its menu ended.
 await nextTask();
 const menu = calls.filter(c => c.method === "Desk.GramMenu").at(-1)!;
 emit("gram:menu", { id: menu.args[0], item: "Rename…" });
 await settle();
 expect(renameField()?.value).toBe("Beta");
});

test("a live update waits while a row is pressed, so the press's click opens that row", async () => {
 const token = await wideTopic();
 threeTopics(token, ["t1", "t2", "t3"]);
 await settle();
 const beta = topicRow("t2")!;
 const at = topicList().children.indexOf(beta);
 beta.dispatchEvent(pointer("pointerdown"));
 threeTopics(token, ["t3", "t1", "t2"]);
 await settle();
 expect(topicList().children[at]).toBe(beta);
 beta.dispatchEvent(pointer("pointerup"));
 topicList().children[at]!.click();
 await nextTask();
 await settle();
 expect([listedIDs(), topicRow("t2") === beta, beta.getAttribute("aria-current")]).toEqual([["t3", "t1", "t2"], true, "true"]);
});

// #879 post-merge review (P1): the rename field's blur reached the window's capture-phase listener
// and ended a held press, so Gamma moved under the pointer and the release clicked the list.
test("a press held through the rename field's blur keeps the rows still until its own pointer comes up", async () => {
 const token = await wideTopic();
 threeTopics(token, ["t1", "t2", "t3"]);
 await settle();
 await fromRow("Rename…");
 const field = renameField()!;
 field.dispatchEvent(new Event("compositionstart"));
 type(field, "日本");
 threeTopics(token, ["t1", "t3", "t2"]);
 await settle();
 const beta = topicRow("t2")!, gamma = topicRow("t3")!;
 const at = topicList().children.indexOf(beta);
 // The primary button presses Beta: the field loses the focus (a blur the window's capture phase
 // sees too) and the composition ends.
 beta.dispatchEvent(pointer("pointerdown"));
 field.dispatchEvent(new Event("compositionend"));
 field.dispatchEvent(new Event("blur"));
 await nextTask();
 // Another pointer (a finger) lifting doesn't end the mouse's press either.
 gamma.dispatchEvent(pointer("pointerup", 0, 2));
 await nextTask();
 expect([listedIDs(), topicList().children[at] === beta]).toEqual([["t2", "t3"], true]);
 // Its own release: its click lands on Beta, which opens, then the list takes the update.
 beta.dispatchEvent(pointer("pointerup"));
 topicList().children[at]!.click();
 await nextTask();
 await settle();
 expect([listedIDs(), beta.getAttribute("aria-current"), gamma.getAttribute("aria-current")]).toEqual([["t3", "t2"], "true", null]);
 // The window itself losing the focus (a native menu, another app) ends a press.
 gamma.dispatchEvent(pointer("pointerdown"));
 threeTopics(token, ["t1", "t2", "t3"]);
 await settle();
 expect(listedIDs()).toEqual(["t3", "t2"]);
 doc.defaultView.dispatchEvent(new Event("blur"));
 await nextTask();
 expect(listedIDs()).toEqual(["t2", "t3"]);
});

// #879 post-merge review (P2, #882): a second button pressed during a primary press sends no
// pointerdown, so the menu took the primary press's row and Close closed that topic.
test("a right click during a primary press on another row is the menu of the row it lands on", async () => {
 const token = await wideTopic();
 threeTopics(token, ["t1", "t2", "t3"]);
 await settle();
 answers["Desk.GramMenu"] = () => true;
 answers["Desk.TopicsClose"] = () => undefined;
 topicRow("t2")!.dispatchEvent(pointer("pointerdown"));
 // The pointer moves to Gamma and the secondary button joins: a contextmenu there, no pointerdown.
 topicRow("t3")!.dispatchEvent(pointer("contextmenu", 2));
 await nextTask();
 const menu = calls.filter(c => c.method === "Desk.GramMenu").at(-1)!;
 emit("gram:menu", { id: menu.args[0], item: "Close" });
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsClose").map(c => c.args[1])).toEqual(["t3"]);
});

// #879 post-merge review (P1): a Start that came back under a pressed draft row left that row's
// click to open a new blank draft over the topic it had just started.
test("a draft row pressed while its Start is out does nothing when the Start comes back before the release", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await openRow("Beta");
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 type(inDraft("topic-draft-input"), "Draft the pack");
 const started = Promise.withResolvers<string>();
 answers["Desk.TopicsNew"] = () => started.promise;
 inDraft("topic-draft-start").click();
 await settle();
 const row = draftRow()!;
 row.dispatchEvent(pointer("pointerdown"));
 started.resolve("t9");
 await settle();
 row.dispatchEvent(pointer("pointerup"));
 row.click();
 await nextTask();
 await settle();
 expect([!!draftPane(), !!draftRow(), topicRow("t9")?.connected(), doc.body.all().some(n => n.className === "topic-chat" && n.connected())]).toEqual([false, false, true, true]);
});

// #869 post-merge review (P2, #873): the focus fell to the page when the element holding it left the
// list. It goes to the new topic's row when the draft's row held it.
test("a Start that comes back while the draft's row has the focus moves it to the new topic's row", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await openRow("Beta");
 await newTopic();
 type(inDraft("topic-draft-title"), "Q4 board pack");
 type(inDraft("topic-draft-input"), "Draft the pack");
 const started = Promise.withResolvers<string>();
 answers["Desk.TopicsNew"] = () => started.promise;
 inDraft("topic-draft-start").click();
 await settle();
 inboxRow().click();
 await settle();
 draftRow()!.focus();
 expect(doc.activeElement === draftRow()).toBe(true);
 started.resolve("t9");
 await settle();
 expect([draftRow(), doc.activeElement === topicRow("t9")]).toEqual([undefined, true]);
});

test("Cancel of a rename the search no longer shows focuses the search field", async () => {
 const token = await wideTopic();
 withActivity(token, { t1: "Drafting the intro" });
 await settle();
 type(searchField(), "drafting");
 await fromRow("Rename…");
 type(renameField()!, "Board pack 2");
 withActivity(token, { t1: "Reviewing figures" });
 await settle();
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-rename-cancel"))!.click();
 await settle();
 expect([renameField(), topicRow("t1"), doc.activeElement === searchField()]).toEqual([undefined, undefined, true]);
});

test("Rename's Cancel and an Esc anywhere in the editor, Save included, leave the title", async () => {
 await wideTopic();
 await fromRow("Rename…");
 type(renameField()!, "Board pack 2");
 const cancel = doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-rename-cancel"))!;
 expect(cancel.shown()).toBe(true);
 cancel.click();
 await settle();
 expect([renameField(), doc.activeElement === topicRow("t1")]).toEqual([undefined, true]);
 await fromRow("Rename…");
 type(renameField()!, "Board pack 2");
 // Esc with Save focused: the key goes to Save and bubbles to the editor.
 const save = doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-rename-save"))!;
 save.focus();
 const esc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
 save.dispatchEvent(esc);
 await settle();
 expect([renameField(), esc.defaultPrevented, calls.some(c => c.method === "Desk.TopicsRename")]).toEqual([undefined, true, false]);
});

test("a Rename's reply keeps the focus on its row, unless the reader moved on", async () => {
 await wideTopic();
 const renamed = Promise.withResolvers<void>();
 answers["Desk.TopicsRename"] = () => renamed.promise;
 await fromRow("Rename…");
 type(renameField()!, "Board pack 2");
 renameField()!.dispatchEvent(key("Enter"));
 await settle();
 expect(doc.activeElement === topicRow("t1")).toBe(true);
 renamed.resolve();
 await settle();
 expect([doc.activeElement?.connected(), doc.activeElement?.dataset.topic]).toEqual([true, "t1"]);
 const again = Promise.withResolvers<void>();
 answers["Desk.TopicsRename"] = () => again.promise;
 await fromRow("Rename…");
 type(renameField()!, "Board pack 3");
 renameField()!.dispatchEvent(key("Enter"));
 await settle();
 searchField().focus();
 again.resolve();
 await settle();
 expect(doc.activeElement).toBe(searchField());
});

test("Not now that goes through while a row's Close is out leaves that Close's later refusal shown", async () => {
 await wideTopic(["Pricing"]);
 const settled = Promise.withResolvers<string>();
 answers["Desk.TopicsSettleSuggestions"] = () => settled.promise;
 sidebar().all().find(n => n.tagName === "button" && n.text() === "Not now")!.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsSettleSuggestions").map(c => c.args.slice(1))).toEqual([[[], ["s1"]]]);
 const close = Promise.withResolvers<void>();
 answers["Desk.TopicsClose"] = () => close.promise;
 await fromRow("Close");
 settled.resolve("");
 await settle();
 close.reject(new Error("The topic has a turn running."));
 await settle();
 expect([listNotice().hidden, listNotice().text()]).toEqual([false, "The topic has a turn running."]);
});

// #550 review (P3): opening the row of the topic already open (wide) cleared the list's notice but
// drew nothing, so the old notice stayed. The notice is drawn as it is cleared; the topic's own
// lifecycle note stays in its conversation.
test("opening the open topic's row clears the notice over the list, not the conversation's", async () => {
 await wideTopic();
 const close = Promise.withResolvers<void>();
 answers["Desk.TopicsClose"] = () => close.promise;
 await fromRow("Close");
 close.reject(new Error("The topic has a turn running."));
 await settle();
 expect(listNotice().text()).toBe("The topic has a turn running.");
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-row") && n.text().includes(TOPIC.title))!.click();
 await settle();
 const action = chatNote("topic-send-note topic-action-note");
 expect([listNotice().hidden, action.hidden, action.text()]).toEqual([true, false, "The topic has a turn running."]);
});

// #539 review (P3): a kept row's day header was matched on the prompt's time alone, so after
// midnight yesterday's prompt still said Today. The header is matched on the label it reads now.
test("a topic's day header says Yesterday once midnight passed, when the topic reads again", async () => {
 const evening = new Date(2026, 10, 25, 23, 0).getTime();
 setSystemTime(new Date(evening));
 try {
  const prompt = { kind: "user", id: "u1", ts_ms: evening - 30 * 60_000, text: "Draft the intro." };
  const { transcript, token } = await openTopic(topicPage({ entries: [prompt] }));
  const day = () => withClass(transcript, "chat-day").map(n => n.text());
  expect(day()).toHaveLength(1);
  expect(day()[0]).toStartWith("Today");
  setSystemTime(new Date(evening + 90 * 60_000));
  emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "idle", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
   offered: true, loaded: true, changed: TOPIC.topicID, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
  await settle();
  expect(day()).toHaveLength(1);
  expect(day()[0]).toStartWith("Yesterday");
 } finally { setSystemTime(); }
});

// The Inbox keeps its rows the same way (drawChat): its day header moves on at midnight too.
test("the Inbox's day header says Yesterday once midnight passed, when the Inbox draws again", async () => {
 const evening = new Date(2026, 10, 25, 23, 0).getTime();
 setSystemTime(new Date(evening));
 try {
  const prompt = { kind: "user", id: "u1", ts_ms: evening - 30 * 60_000, text: "Draft the intro." };
  await openPage("chat", topicPage(), topicPage({ entries: [prompt] }));
  const day = () => withClass(inboxTranscript(), "chat-day").map(n => n.text());
  expect(day()).toHaveLength(1);
  expect(day()[0]).toStartWith("Today");
  setSystemTime(new Date(evening + 90 * 60_000));
  const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
  twoTopics(token);
  await settle();
  expect(day()).toHaveLength(1);
  expect(day()[0]).toStartWith("Yesterday");
 } finally { setSystemTime(); }
});

/** A topics:changed for the open page: herdr's list of one topic, Board pack, in state. */
function listed(token: string, state: string, stale: boolean) {
 const ms = Date.now() - 60_000;
 emit("topics:changed", { token, topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state, turns: 0, queued: 0, created_unix_ms: ms, last_activity_unix_ms: ms }],
  offered: true, loaded: true, stale, suggestions: [], suggestionsServed: false, requestedMs: Date.now() });
}

/** Starts dictation from the composer's mic; returns its token (Dictation.Start's). */
async function dictate(slot: FakeElement): Promise<string> {
 // Answered: the page's dictation queue waits on each call (one capture at a time).
 answers["Dictation.Start"] = () => undefined; answers["Dictation.Stop"] = () => undefined;
 slot.all().find(n => n.tagName === "button" && n.className.includes("composer-microphone"))!.click();
 await settle();
 const start = calls.filter(c => c.method === "Dictation.Start").at(-1);
 if (!start) throw new Error("dictation didn't start");
 return String(start.args[0]);
}

// #533: dictation started in Board pack kept writing after the composer moved to Beta: its next
// result replaced Beta's draft. Changing drafts stops the capture.
test("dictation stops when the composer moves to another topic; a late result writes nowhere", async () => {
 const { slot, input, token } = await openTopic();
 twoTopics(token);
 await settle();
 const dictation = await dictate(slot);
 emit("dictation:changed", { token: dictation, state: "recording", text: "Alpha words" });
 await settle();
 expect(input!.value).toBe("Alpha words");
 await openRow("Beta");
 expect(calls.filter(c => c.method === "Dictation.Stop").map(c => c.args[0])).toEqual([dictation]);
 expect(input!.disabled).toBe(false);
 type(input!, "Beta draft");
 emit("dictation:changed", { token: dictation, state: "recording", text: "Alpha words and more" });
 await settle();
 expect(input!.value).toBe("Beta draft");
});

// #533: the field's disabled state is the topic's and dictation's together: stopping dictation in
// a topic that closed meanwhile leaves its field disabled.
test("stopping dictation keeps a closed topic's field disabled", async () => {
 const { slot, input, token } = await openTopic();
 await dictate(slot);
 expect(input!.disabled).toBe(true);
 listed(token, "closed", false);
 await settle();
 slot.all().find(n => n.tagName === "button" && n.className.includes("composer-microphone"))!.click();
 await settle();
 expect(input!.disabled).toBe(true);
});

test("a topic herdr read from the session file (state unknown) claims neither Idle nor Working, in its row or its header", async () => {
 await openPage("topics", topicPage());
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 const statuses = () => withClass(doc.body, "topic-status").map(n => n.text());
 // herdr #520: before omp first answers, the list comes from disk, stale, every state unknown.
 listed(token, "unknown", true);
 await settle();
 expect(statuses()).toEqual([]);
 // omp answered: the row says so.
 listed(token, "running", false);
 await settle();
 expect(statuses()).toEqual(["Working"]);
 // The open topic's header too (the narrow page keeps the list's rows, hidden).
 listed(token, "unknown", true);
 await settle();
 doc.body.all().find(n => n.tagName === "button" && n.text().includes(TOPIC.title))!.click();
 await settle();
 const chat = doc.body.all().find(n => n.className === "topic-chat")!;
 expect(statuses()).toEqual([]);
 expect(withClass(chat, "chat-working")).toEqual([]);
 listed(token, "running", false);
 await settle();
 expect([withClass(chat, "topic-status").map(n => n.text()), statuses().length]).toEqual([["Working"], 2]);
});

// herdr-app #559405: the chat's up arrow (Jump to my previous message) on the web. An owner's browser
// (an owner link) opens its agents as the gate's guest views; a herdr whose owner gate stamps the
// browser's prompts as the owner's (turn origin "mine", herdr-app 559688) says so in the pong that
// opens Chat (GuestChat.ownerOrigin, web/desk.ts guestChatAvailable, #575). Then the chat has the
// arrow and lands on them; an owner link to an older herdr and a guest's never show it; the
// desktop's is as before.
// An owner's turn as the pinned herdr sends it: no origin (herdr 1bc05a52 agent_transcript/mod.rs
// user_entry; only a matched non-owner turn gets "other").
const ownerPrompt = (id: string, text: string, extra: Record<string, unknown> = {}) => ({ kind: "user", id, ts_ms: Date.now() - 500, text, author: "owner", ...extra });
const GITMOOT = ownerPrompt("u0", "gitmoot: review PR 12", { origin: "other" });

/** Opens the agent's chat once, as `view` (an AgentView's fields over a desktop owner's), for a
 *  `web` reader (a guest's or a web owner's connection and the pong that opens Chat, or how each
 *  Chat check answers; none on the desktop; `heldShare` holds the page's second Desk.State, the
 *  Gram's share, until it settles), with the Inbox answering live reads from `live` (all of it
 *  first, what follows later). */
async function openChat(view: Record<string, unknown>, live: { entries: unknown[] }, web?: { ownerScope?: string; chat: GuestChat | Answer; heldShare?: Promise<void> }) {
 // A page of its own: no chat remembered from before.
 emit("state:changed", { phase: "idle" });
 const read = (_token: unknown, after: unknown) => {
  const from = after === "" ? 0 : Number(String(after).slice("live".length));
  return topicPage({ session_id: "s-live", after: `live${live.entries.length}`, entries: live.entries.slice(from) });
 };
 await openPage("chat", topicPage(), read, { topicSessions: [], ...view }, {
  "Desk.TopicsAvailable": () => false,
  ...(web ? {
   "Desk.GuestChatAvailable": typeof web.chat === "function" ? web.chat : () => web.chat,
   "Desk.State": (() => {
    const state = { phase: "connected", guest: { features: { gram: false }, ...(web.ownerScope ? { ownerScope: web.ownerScope } : {}) } };
    let asked = 0;
    return () => (asked++ === 1 && web.heldShare ? web.heldShare.then(() => state) : state);
   })(),
  } : {}),
 });
 expect(calls.filter(c => c.method === "Desk.OpenAgentView")).toHaveLength(1);
 const scroll = doc.body.all().find(n => n.className === "chat-scroll")!;
 const jump = doc.body.all().find(n => n.classList.contains("chat-jump-previous-mine"))!;
 return { scroll, jump };
}
/** Lays the chat out: each row at its top in the scroller's content (rows `tops` names), the view
 *  scrolled to the end of 3000 px of content in a 600 px window. */
function layOut(scroll: FakeElement, tops: Record<string, number>) {
 for (const [id, top] of Object.entries(tops)) {
  const row = scroll.querySelector(`[data-id="${id}"]`);
  if (!row) throw new Error(`no row ${id}`);
  row.getBoundingClientRect = () => ({ left: 0, top: top - scroll.scrollTop, right: 100, bottom: top - scroll.scrollTop + 100, width: 100, height: 100 });
 }
 scroll.scrollHeight = 3000; scroll.clientHeight = 600; scroll.scrollTop = 2400;
 (scroll as unknown as { onscroll: () => void }).onscroll();
}
const TOPS = { u0: 200, u1: 1200 };

test("an owner's browser has the up arrow, which lands on the prompt the owner sent from it", async () => {
 const live = { entries: [GITMOOT, reply("r0", "Reviewed")] };
 const { scroll, jump } = await openChat({ guest: true }, live, { ownerScope: "chat", chat: { available: true, ownerOrigin: true } });
 answers["Desk.ChatPrompt"] = () => { live.entries.push(ownerPrompt("u1", "Fix the build", { origin: "mine" }), reply("r1", "Fixed")); return JSON.stringify({ delivery: "submitted" }); };
 const input = doc.body.all().find(n => n.tagName === "textarea")!;
 type(input, "Fix the build");
 input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(calls.filter(c => c.method === "Desk.ChatPrompt").map(c => c.args[1])).toEqual(["Fix the build"]);
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(false);
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
 // gitmoot's prompt above is not the owner's: the next tap stays.
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
});

// #584: a Chat check whose ping failed is no answer. The page stays on Terminal as before and
// the owner's Refresh asks again: Chat opens, reads the transcript, and has the up arrow the
// same pong allows.
test("an owner link whose Chat check failed opens Chat on Refresh, with the arrow from that pong", async () => {
 const live = { entries: [GITMOOT, ownerPrompt("u1", "Fix the build", { origin: "mine" }), reply("r1", "Fixed")] };
 let checks = 0;
 const chat = () => { if (checks++ === 0) throw new Error("try again"); return { available: true, ownerOrigin: true }; };
 const { scroll, jump } = await openChat({ guest: true }, live, { ownerScope: "chat", chat });
 const reads = () => calls.filter(c => c.method === "Desk.ChatTranscript").length;
 const modes = doc.body.all().find(n => n.classList.contains("chat-terminal-switch"))!;
 expect([checks, reads(), modes.hidden, jump.hidden]).toEqual([1, 0, true, true]);
 refreshButton().click();
 await settle();
 expect([checks, reads() > 0, modes.hidden]).toEqual([2, true, false]);
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(false);
});

test("two Refreshes over a failed Chat check take Chat once", async () => {
 let checks = 0;
 const answered = Promise.withResolvers<GuestChat>();
 const chat = () => { if (checks++ === 0) throw new Error("try again"); return answered.promise; };
 await openChat({ guest: true }, { entries: [] }, { ownerScope: "chat", chat });
 refreshButton().click(); refreshButton().click();
 await settle();
 answered.resolve({ available: true, ownerOrigin: true });
 await settle();
 // Both checks answered; only the first taken asks for Topics (a page without Chat never does).
 expect([checks, calls.filter(c => c.method === "Desk.TopicsAvailable").length]).toEqual([3, 1]);
});

// #587: the page takes a Chat check's answer in one place. A Refresh while the page is still
// opening asks nothing (the first check isn't taken yet), so the opening's failed check can't
// come back over the Chat a Refresh opened.
test("a Refresh while the opening's reply is held asks nothing; the Refresh after it opens Chat for good", async () => {
 let checks = 0;
 const chat = () => { if (checks++ === 0) throw new Error("try again"); return { available: true, ownerOrigin: true }; };
 const share = Promise.withResolvers<void>();
 // The page opens until its held reply lands: not awaited here.
 const opened = openChat({ guest: true }, { entries: [] }, { ownerScope: "chat", chat, heldShare: share.promise });
 await settle();
 const reads = () => calls.filter(c => c.method === "Desk.ChatTranscript").length;
 refreshButton().click();
 await settle();
 share.resolve();
 await opened;
 await settle();
 const modes = doc.body.all().find(n => n.classList.contains("chat-terminal-switch"))!;
 // The opening took its failed check: Terminal, and Chat was never shown and taken back.
 expect([checks, reads(), modes.hidden]).toEqual([1, 0, true]);
 refreshButton().click();
 await settle();
 expect([checks, reads() > 0, modes.hidden]).toEqual([2, true, false]);
});

// #587: a Refresh that opens Chat leaves the hidden terminal alone (its replacement stream could
// only fail into the Chat); one that stays on Terminal reconnects it (Desk.StopTerminal ends the
// old stream first, unanswered here).
const stops = () => calls.filter(c => c.method === "Desk.StopTerminal").length;
test("a Refresh that opens Chat doesn't reconnect the terminal", async () => {
 let checks = 0;
 const chat = () => { if (checks++ === 0) throw new Error("try again"); return { available: true, ownerOrigin: true }; };
 await openChat({ guest: true }, { entries: [] }, { ownerScope: "chat", chat });
 refreshButton().click();
 await settle();
 expect([checks, stops(), calls.filter(c => c.method === "Desk.ChatTranscript").length > 0]).toEqual([2, 0, true]);
});

test("a Refresh whose Chat check fails again reconnects the terminal", async () => {
 let checks = 0;
 await openChat({ guest: true }, { entries: [] }, { ownerScope: "chat", chat: () => { checks++; throw new Error("try again"); } });
 refreshButton().click();
 await settle();
 expect([checks, stops()]).toEqual([2, 1]);
});

test("a pong without Chat keeps the page on Terminal, and Refresh doesn't ask again", async () => {
 let checks = 0;
 await openChat({ guest: true }, { entries: [] }, { ownerScope: "chat", chat: () => { checks++; return { available: false, ownerOrigin: true }; } });
 refreshButton().click();
 await settle();
 expect([checks, calls.filter(c => c.method === "Desk.ChatTranscript").length]).toEqual([1, 0]);
});

// An older herdr records the browser's prompts as other: the arrow would skip them (#575).
test("an owner link to a herdr without owner-browser origins has no up arrow", async () => {
 const live = { entries: [GITMOOT, ownerPrompt("u1", "Fix the build"), reply("r1", "Fixed")] };
 const { scroll, jump } = await openChat({ guest: true }, live, { ownerScope: "chat", chat: { available: true, ownerOrigin: false } });
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(true);
});

test("a guest's view never has the up arrow, even with the owner's prompts above", async () => {
 const live = { entries: [GITMOOT, ownerPrompt("u1", "Fix the build"), reply("r1", "Fixed")] };
 const { scroll, jump } = await openChat({ guest: true, guestSelf: "nike", guestOwner: "Jerry" }, live, { chat: { available: true, ownerOrigin: false } });
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(true);
});

test("the desktop's arrow lands on the owner's prompts herdr marks as theirs, never on one marked other", async () => {
 const live = { entries: [GITMOOT, ownerPrompt("u1", "Fix the build"), reply("r1", "Fixed")] };
 const { scroll, jump } = await openChat({}, live);
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(false);
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
});

// herdr #630: a host advertising capabilities.transcript_owner_origin marks the owner's app turns
// "mine" (AgentView.transcriptOwnerOrigin); there an unmarked turn (a script's the host did not
// match) is not the owner's. A host without it keeps the older rule above.
const MINE_PROMPT = ownerPrompt("u1", "Fix the build", { origin: "mine" });
test("on a host that marks the owner's turns the arrow lands only on one marked mine", async () => {
 const live = { entries: [ownerPrompt("u0", "lint it"), MINE_PROMPT, reply("r1", "Fixed")] };
 const { scroll, jump } = await openChat({ transcriptOwnerOrigin: true }, live);
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(false);
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
 // The unmarked turn above is not the owner's: the next tap stays.
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
});

const UNMARKED = () => ({ entries: [ownerPrompt("u0", "lint it"), ownerPrompt("u1", "Fix the build"), reply("r1", "Fixed")] });
test("on a host that marks the owner's turns unmarked turns give no arrow", async () => {
 const { scroll, jump } = await openChat({ transcriptOwnerOrigin: true }, UNMARKED());
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(true);
});

test("on a host that does not mark them the same unmarked turns are the owner's", async () => {
 const { scroll, jump } = await openChat({}, UNMARKED());
 layOut(scroll, TOPS);
 expect(jump.hidden).toBe(false);
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(TOPS.u1 - 12);
});

test("Open outlines a prompt history entry on a host that marks the owner's turns only in a turn marked mine", async () => {
 for (const [marks, origin, outlined] of [[true, "mine", true], [true, undefined, false], [false, undefined, true]] as const) {
  const now = Date.now();
  const live = topicPage({ session_id: `s630-${marks}-${origin}`, entries: [ownerPrompt("u1", "Ship it", origin ? { origin } : {}), reply("r1", "Shipped.")] });
  emit("state:changed", { phase: "idle" });
  await openPage("chat", topicPage(), () => live, { topicSessions: [], ...(marks ? { transcriptOwnerOrigin: true } : {}) }, { "Desk.TopicsAvailable": () => false });
  const undo = layOutDrawn();
  try {
   await page.selectInteraction(target, undefined, false, repliedRow("Ship it", "Shipped.", now));
   await settle();
   expect([marks, origin, chatScrollTop() === 1188]).toEqual([marks, origin, outlined]);
  } finally { undo(); page.closeInteraction(); }
 }
});

test("loading Earlier messages after a live read failure keeps the live-read notice until a live read succeeds", async () => {
 let failLive = false;
 let failOlder = false;
 const first = topicPage({
  before: "b1",
  after: "a1",
  working: { intent: "Running", tool: "bash", since_ms: 1 },
  entries: [{ kind: "reply", id: "r2", ts_ms: 2, text: "Latest reply", final: true }],
 });
 const older = topicPage({
  after: "a1",
  entries: [{ kind: "reply", id: "r1", ts_ms: 1, text: "Older reply", final: true }],
 });
 await openPage("topics", first, topicPage(), {}, {
  "Desk.TopicTranscript": (_tok: unknown, _tid: unknown, _after: unknown, before: unknown) => {
   if (before) {
    if (failOlder) throw new Error("Older page unavailable");
    return older;
   }
   if (failLive) throw new Error("Live transcript read failed");
   return first;
  },
 });
 const row = doc.body.all().find(n => n.tagName === "button" && n.text().includes(TOPIC.title));
 if (!row) throw new Error("no row for the topic");
 row.click();
 await settle();
 const chat = doc.body.all().find(n => n.className === "topic-chat")!;
 const notice = chat.all().find(n => n.className.includes("topic-notice"))!;
 const earlier = chat.all().find(n => n.tagName === "button" && n.text() === "Earlier messages")!;
 expect(notice.textContent).toBe("");
 expect(earlier.hidden).toBe(false);

 const token = calls.find(c => c.method === "Desk.OpenAgentView")!.args[1];
 const fireTopics = () => emit("topics:changed", {
  token,
  topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "working", turns: 1, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 2 }],
  offered: true,
  loaded: true,
  changed: TOPIC.topicID,
  suggestions: [],
  suggestionsServed: false,
  requestedMs: Date.now(),
 });

 // Trigger a live-read failure (e.g. topics changed event).
 failLive = true;
 fireTopics();
 await settle();
 expect(notice.textContent).toBe("Live transcript read failed");

 // A history failure shows its own message, then a successful Earlier messages
 // restores the still-unrecovered live-read failure notice instead of clearing it.
 failOlder = true;
 earlier.click();
 await settle();
 expect(notice.textContent).toBe("Older page unavailable");

 failOlder = false;
 earlier.click();
 await settle();
 expect(chat.text()).toContain("Older reply");
 expect(notice.textContent).toBe("Live transcript read failed");

 // Once a live read succeeds, the live-read notice clears.
 failLive = false;
 fireTopics();
 await settle();
 expect(notice.textContent).toBe("");
});

// herdrup #890 + #891: an agy background command followed by a reply keeps its live command
// preview while active, without promoting historical running steps; once a Topic transitions to
// dead ("Stopped") or closed ("Closed"), live previews and working footer clear while retaining
// the transcript as history.
test("a running command stays visible past a later reply (#890) and clears when a Topic stops or closes (#891)", async () => {
 stored.set("chat.showDetails", "true");
 const page = topicPage({
  working: { intent: "Run command", tool: "run_command", since_ms: 1000 },
  entries: [
   { kind: "user", id: "u0", ts_ms: 100, text: "Earlier" },
   { kind: "step", id: "s-old", ts_ms: 200, tool: "run_command", intent: "Run command", detail: "old-stale-cmd", status: "running" },
   { kind: "reply", id: "r0", ts_ms: 300, text: "Earlier reply" },
   { kind: "user", id: "u1", ts_ms: 900, text: "Start server" },
   { kind: "step", id: "s-bg", ts_ms: 1000, tool: "run_command", intent: "Run command", detail: "bun run dev", status: "running" },
   { kind: "reply", id: "r1", ts_ms: 1200, text: "Started in background." },
  ],
 });
 const { transcript, token } = await openTopic(page);
 // Live background command preview is shown even though a reply followed it; stale historical step is not.
 expect(withClass(transcript, "chat-running-cmd").map(n => n.textContent)).toEqual(["bun run dev"]);
 expect(withClass(transcript, "chat-working")).toHaveLength(1);
 expect(transcript.text()).toContain("Started in background.");

 // Topic worker transitions to dead ("Stopped") while the transcript file still holds a stale working snapshot.
 emit("topics:changed", {
  token,
  topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "dead", turns: 1, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1200 }],
  offered: true,
  loaded: true,
  suggestions: [],
  suggestionsServed: false,
  requestedMs: Date.now(),
 });
 await settle();
 expect(withClass(transcript, "chat-running-steps")).toHaveLength(0);
 expect(withClass(transcript, "chat-working")).toHaveLength(0);
 expect(transcript.text()).toContain("Started in background.");
 expect(transcript.text()).toContain("bun run dev");

 // Same when closed.
 emit("topics:changed", {
  token,
  topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "closed", turns: 1, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1200 }],
  offered: true,
  loaded: true,
  suggestions: [],
  suggestionsServed: false,
  requestedMs: Date.now(),
 });
 await settle();
 expect(withClass(transcript, "chat-running-steps")).toHaveLength(0);
 expect(withClass(transcript, "chat-working")).toHaveLength(0);
 expect(transcript.text()).toContain("Started in background.");
});

test("a picture attached in a topic opens in full from that topic's composer (#1205)", async () => {
 const { slot, token } = await openTopic();
 answers["Desk.PaneStagedImage"] = (...asked: unknown[]) => `full:${asked.join("|")}`;
 const picture = { ...file("shot.png"), mime: "image/png", isImage: true, thumbnail: "data:image/jpeg;base64,AAAA" };
 emit("pane:attachments", { token, scope: "t1", files: [picture], note: "" });
 withClass(slot, "gchip-thumb")[0]!.click();
 await settle();
 expect(withClass(doc.body, "chat-reply-image-lightbox-img")[0]!.src).toBe(`full:${token}|t1|${picture.path}`);
});

test("staged composer attachments are isolated per topic and Inbox", async () => {
 const { slot, token } = await openTopic();
 twoTopics(token);
 await settle();
 // Attach a file in Topic A (Board pack, t1).
 emit("pane:attachments", { token, scope: "t1", files: [file("topic-a.pdf")], note: "" });
 expect(withClass(slot, "gchip").map(c => c.text())).toEqual(["topic-a.pdf2 KB"]);
 // Switch to Topic B (Beta, t2): Topic B must have 0 attachments.
 await openRow("Beta");
 const betaSlot = doc.body.all().find(n => n.className === "topic-composer-slot")!;
 expect(withClass(betaSlot, "gchip")).toHaveLength(0);
 // Late progress event for Topic A while viewing Topic B must NOT leak into Topic B.
 emit("pane:attachments", { token, scope: "t1", files: [file("topic-a-updated.pdf")], note: "" });
 expect(withClass(betaSlot, "gchip")).toHaveLength(0);
 // Switch to Inbox: Inbox must have 0 attachments.
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-inbox-link"))!.click();
 await settle();
 expect(withClass(doc.body, "gchip")).toHaveLength(0);
 // The sidebar stayed open: Topic A is one row away, its attachment restored.
 expect(sidebar().dataset.open).toBe("true");
 await openRow(TOPIC.title);
 const topicASlot = doc.body.all().find(n => n.className === "topic-composer-slot")!;
 expect(withClass(topicASlot, "gchip").map(c => c.text())).toEqual(["topic-a-updated.pdf2 KB"]);
});

// #745: the desktop runs each call at once and in no order, so a topic reported by an earlier call
// could come late: the file landed in the Inbox. Every attachment call names the topic on screen.
test("each attachment call names the conversation on screen, right after a direct switch too", async () => {
 const { token } = await openTopic();
 twoTopics(token);
 await settle();
 for (const method of ["PaneAttachFiles", "PanePickFiles", "PanePasteClipboard", "PaneRemoveAttachment", "PaneRetryAttachment"]) answers["Desk." + method] = () => true;
 const attachments = async (scope: string) => {
  const input = withClass(doc.body, "chat-composer")[0]!.all().find(n => n.tagName === "textarea")!;
  calls = [];
  doc.pointed = input;
  emit("mygo:file-drop", { paths: ["/Users/me/notes.pdf"], x: 40, y: 600 });
  await settle();
  labelled("Attach file").click();
  await settle();
  const paste = [...input.held.get("paste")!][0] as (e: unknown) => void;
  paste({ isTrusted: true, clipboardData: { types: ["Files"], getData: () => "" }, preventDefault() {} });
  await settle();
  emit("pane:attachments", { token, scope, files: [{ ...file("notes.pdf"), state: "uploadFailed", failed: true }], note: "" });
  doc.body.all().find(n => n.getAttribute("aria-label") === "Retry notes.pdf")!.click();
  labelled("Remove notes.pdf").click();
  await settle();
  return calls.filter(c => /^Desk\.Pane(Attach|Pick|Paste|Remove|Retry)/.test(c.method)).map(c => [c.method, ...c.args]);
 };
 const named = (scope: string) => [
  ["Desk.PaneAttachFiles", token, scope, ["/Users/me/notes.pdf"]],
  ["Desk.PanePickFiles", token, scope],
  ["Desk.PanePasteClipboard", token, scope],
  ["Desk.PaneRetryAttachment", token, scope, "/tmp/notes.pdf"],
  ["Desk.PaneRemoveAttachment", token, scope, "/tmp/notes.pdf"],
 ];
 await openRow("Beta");
 expect(await attachments("t2")).toEqual(named("t2"));
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-inbox-link"))!.click();
 await settle();
 expect(await attachments("")).toEqual(named(""));
});

/** The switch's Topics toggle, and the page with the sidebar out or away (a saved choice outlives a test). */
const topicsToggle = () => doc.body.all().find(n => n.tagName === "button" && n.className.includes("mode-topics"))!;
async function sidebarIs(open: boolean) {
 if ((sidebar().dataset.open === "true") === open) return;
 topicsToggle().click();
 await settle();
}

test("Topics slides the sidebar over the Inbox chat and back: the chat stays, the Inbox row is selected, a topic swaps the right side", async () => {
 await openPage("topics", topicPage());
 await sidebarIs(true);
 const body = doc.body.all().find(n => n.className === "interaction-body")!;
 const chatSurface = body.all().find(n => n.className === "chat-surface")!;
 expect([sidebar().dataset.open, body.dataset.sidebar, body.dataset.mode, topicsToggle().getAttribute("aria-pressed"), inboxRow().getAttribute("aria-current"), topicsContent().hidden]).toEqual(["true", "open", "chat", "true", "true", true]);
 expect([chatSurface.hidden, !!chatSurface.inert]).toEqual([false, false]);
 // A topic takes the right side; the sidebar stays and the Inbox row lets go.
 await openRow(TOPIC.title);
 expect([sidebar().dataset.open, topicsContent().hidden, inboxRow().getAttribute("aria-current"), body.dataset.topic, !!chatSurface.inert]).toEqual(["true", false, null, "open", true]);
 // Topics again slides the sidebar away; the topic stays and widens.
 topicsToggle().click();
 await settle();
 expect([sidebar().dataset.open, body.dataset.sidebar, topicsToggle().getAttribute("aria-pressed"), topicsContent().hidden]).toEqual(["false", "closed", "false", false]);
 topicsToggle().click();
 await settle();
 expect(sidebar().dataset.open).toBe("true");
 // The Inbox row brings the Inbox chat back, the sidebar still out.
 inboxRow().click();
 await settle();
 expect([sidebar().dataset.open, topicsContent().hidden, inboxRow().getAttribute("aria-current"), body.dataset.topic]).toEqual(["true", true, "true", undefined]);
});

test("openInteractionFind is ignored while a topic covers the Inbox chat and opens Find over the Inbox chat", async () => {
 await openTopic();
 const findBar = doc.body.all().find(n => n.classList.contains("pane-find"))!;
 const titleBlock = doc.body.all().find(n => n.className === "pane-title-block")!;
 expect(findBar.hidden).toBe(true);
 expect(titleBlock.hidden).toBe(false);
 expect(page.openInteractionFind()).toBe(false);
 expect(findBar.hidden).toBe(true);
 expect(titleBlock.hidden).toBe(false);
 // On the Inbox chat (the sidebar still open), openInteractionFind opens Find as expected.
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-inbox-link"))!.click();
 await settle();
 expect(page.openInteractionFind()).toBe(true);
 expect(findBar.hidden).toBe(false);
 expect(titleBlock.hidden).toBe(true);
});

test("start_failed and disappearance of a 0-turn starting topic return cleanly to Inbox", async () => {
 const { token } = await openTopic();
 const seedMsg = "The earlier messages are too long to copy into a new topic. Try again, or start the topic without them.";
 // Case 1: start_failed event arrives for the open topic -> returns to Inbox with the problem shown.
 emit("topics:changed", {
  token,
  topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "starting", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, suggestions: [], suggestionsServed: true, requestedMs: Date.now(),
 });
 await settle();
 emit("topics:changed", {
  token,
  topics: [],
  offered: true, loaded: true,
  startFailed: { topicID: TOPIC.topicID, suggestionID: "sg1", problem: seedMsg },
  suggestions: [{ suggestion_id: "sg1", title: "Board pack", reason: "Big thread", message_ids: ["u1"], created_unix_ms: 1 }],
  suggestionsServed: true, requestedMs: Date.now() + 10,
 });
 await settle();
 const body = doc.body.all().find(n => n.className === "interaction-body")!;
 expect([body.dataset.mode, body.dataset.topic, topicsContent().hidden, inboxRow().getAttribute("aria-current")]).toEqual(["chat", undefined, true, "true"]);
 const status = doc.body.all().find(n => n.className === "interaction-status" && !n.className.includes("topic-notice"))!;
 expect(status.textContent).toBe(seedMsg);


 // Case 2: guest / missed event — 0-turn starting topic disappears from a fresh list -> returns to Inbox.
 page.closeInteraction();
 calls = [];
 const second = await openTopic();
 emit("topics:changed", {
  token: second.token,
  topics: [{ topic_id: TOPIC.topicID, title: TOPIC.title, state: "starting", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 }],
  offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now(),
 });
 await settle();
 emit("topics:changed", {
  token: second.token,
  topics: [],
  offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 10,
 });
 await settle();
 expect(doc.body.all().find(n => n.className === "interaction-body")!.dataset.topic).toBeUndefined();
});

test("TopicChat instances are retained across topic switches with scroll position and Jump-to-latest", async () => {
 const readsByTopic: Record<string, string[]> = {};
 await openPage("topics", topicPage());
 answers["Desk.TopicTranscript"] = (_t: unknown, topicID: unknown, after: unknown) => {
  const id = String(topicID);
  (readsByTopic[id] ??= []).push(String(after));
  return topicPage({
   session_id: `s-${id}`,
   after: `a-${id}-1`,
   entries: [reply(`r-${id}`, `Hello from ${id}`)],
  });
 };
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 twoTopics(token);
 await settle();
 // Open Topic A (t1)
 doc.body.all().find(n => n.tagName === "button" && n.className.includes("topic-row") && n.text().includes(TOPIC.title))!.click();
 await settle();
 const chatA = doc.body.all().find(n => n.className === "topic-chat")!;
 const transcriptA = withClass(chatA, "topic-transcript")[0]!;
 expect(transcriptA.text()).toContain("Hello from t1");
 // Simulate scrolling up in Topic A: Jump-to-latest shows.
 transcriptA.scrollHeight = 1000; transcriptA.clientHeight = 300; transcriptA.scrollTop = 200;
 transcriptA.dispatchEvent(new Event("scroll"));
 const jumpA = withClass(chatA, "topic-jump-latest")[0]!;
 expect(jumpA.hidden).toBe(false);
 // Switch to Topic B (t2), then switch back to Topic A (t1).
 await openRow("Beta");
 expect(doc.body.all().find(n => n.className === "topic-chat")!).not.toBe(chatA);
 await openRow(TOPIC.title);
 const chatAAgain = doc.body.all().find(n => n.className === "topic-chat")!;
 // Same TopicChat DOM instance retained, scroll position restored, incremental after read used!
 expect(chatAAgain).toBe(chatA);
 expect(transcriptA.scrollTop).toBe(200);
 expect(readsByTopic["t1"]).toEqual(["", "a-t1-1"]);
 // Clicking Jump-to-latest jumps back to bottom and hides the button.
 jumpA.click();
 expect(transcriptA.scrollTop).toBe(1000);
 expect(jumpA.hidden).toBe(true);
});

test("topicTranscriptUnsupported pre-check shows clean unavailable state without calling Desk.TopicTranscript", async () => {
 await openPage("topics", topicPage(), topicPage(), { topicTranscriptUnsupported: true });
 const row = doc.body.all().find(n => n.tagName === "button" && n.text().includes(TOPIC.title))!;
 row.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicTranscript")).toHaveLength(0);
 const notice = doc.body.all().find(n => n.className.includes("topic-notice"))!;
 expect(notice.textContent).toBe("This server can't show a topic's conversation.");
});

async function openChatMode(inbox: string | ((...args: unknown[]) => string | Promise<string>) = topicPage()) {
 await openPage("chat", topicPage(), inbox);
 const body = doc.body.all().find(n => n.className === "interaction-body")!;
 if (body.dataset.mode !== "chat") {
  doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
  await settle();
 }
}

test("Notice=N3 send delivery notice auto-clears once reconcileOutgoing matches the sent prompt, without clearing unrelated errors", async () => {
 await withHeldPoll(async poll => {
  let entries: Record<string, unknown>[] = [];
  await openChatMode(() => topicPage({ entries }));
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", note: "Sent to terminal; agent submission not verified" });

  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = "check deploy";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();

  expect(statusText()).toBe("Sent to terminal; agent submission not verified");

  // Once the sent prompt appears in the transcript, the send-delivery notice auto-clears.
  entries = [{ kind: "user", id: "u-deploy", ts_ms: Date.now(), text: "check deploy", author: "owner" }];
  await poll();
  expect(statusText()).toBe("");
 });
});

test("agent_prompt_unsubmitted shows Waiting for Enter in terminal with an inline Press Enter button that sends CR right from ChatView", async () => {
 await withHeldPoll(async () => {
  await openChatMode(topicPage());
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => undefined;

  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = "ship it";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();

  const status = doc.body.all().find(n => n.className === "interaction-status")!;
  expect(status.text()).toContain("Waiting for Enter in terminal");
  const pressEnter = status.all().find(n => n.tagName === "button" && n.className === "interaction-status-action")!;
  expect(pressEnter).toBeDefined();
  expect(pressEnter.textContent).toBe("Press Enter");

  pressEnter.click();
  await settle();

  const inputCalls = calls.filter(c => c.method === "Desk.TerminalPressEnter");
  expect(inputCalls).toHaveLength(1);
  expect(inputCalls[0]!.args.slice(1)).toEqual([""]);
  // Stays in ChatView and clears the send notice.
  expect(doc.body.all().find(n => n.className === "interaction-body")!.dataset.mode).toBe("chat");
  expect(status.text()).toBe("");
 });
});

test("slow ChatPrompt RPC stamps outgoing until at RPC return time, and working-to-idle transition keeps Accepted by agent (#841)", async () => {
 const base = 1_800_000_000_000;
 setSystemTime(new Date(base));
 try {
  await withHeldPoll(async poll => {
   let working: { intent: string } | undefined;
   await openChatMode(() => topicPage({ working }));
   let resolveSend!: (v: string) => void;
   answers["Desk.ChatPrompt"] = () => new Promise<string>(r => { resolveSend = r; });

   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = "slow upload prompt";
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
   await settle();

   // Simulate a 70s upload / RPC duration before Desk.ChatPrompt resolves.
   setSystemTime(new Date(base + CHAT_SEND_FOLLOW_MS + 7_000));
   resolveSend(JSON.stringify({ delivery: "submitted" }));
   await settle();

   // 1s after RPC return: until was stamped at RPC return time, so it must NOT flip to notSeen!
   setSystemTime(new Date(base + CHAT_SEND_FOLLOW_MS + 8_000));
   await poll();
   const receipt = () => doc.body.all().find(n => n.className === "chat-send-receipt")!.textContent;
   expect(receipt()).toBe("Accepted by agent");

   // While the agent is actively working, past the deadline it extends grace and keeps "Accepted by agent" (never "Queued" or "Not seen").
   working = { intent: "Running tests" };
   setSystemTime(new Date(base + 3 * CHAT_SEND_FOLLOW_MS));
   await poll();
   expect(receipt()).toBe("Accepted by agent");

   // After the agent goes idle, it still reads "Accepted by agent" during the extended grace window.
   working = undefined;
   setSystemTime(new Date(base + 3 * CHAT_SEND_FOLLOW_MS + 5_000));
   await poll();
   expect(receipt()).toBe("Accepted by agent");
  });
 } finally {
  setSystemTime();
 }
});

test("P1 #1: Press Enter clears when its own send matches despite an older unconfirmed send, and is suppressed if transcript matches before RPC returns", async () => {
 await withHeldPoll(async poll => {
  let entries: Record<string, unknown>[] = [];
  await openChatMode(() => topicPage({ entries }));
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;

  // Case A: Send #1 stays unconfirmed; Send #2 gets agent_prompt_unsubmitted (shows Press Enter).
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", note: "Sent to terminal; agent submission not verified" });
  send("older unconfirmed");
  await settle();

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  send("second prompt");
  await settle();
  expect(status().all().some(n => n.className === "interaction-status-action")).toBe(true);

  // Transcript matches Send #2 while Send #1 is STILL unconfirmed in outgoing -> Send #2's Press Enter must clear!
  entries = [{ kind: "user", id: "u-second", ts_ms: Date.now(), text: "second prompt", author: "owner" }];
  await poll();
  expect(status().text()).toBe("");
  expect(status().all().some(n => n.className === "interaction-status-action")).toBe(false);

  // Case B: Send #3's prompt lands in transcript BEFORE its RPC returns agent_prompt_unsubmitted -> suppress notice & Press Enter!
  let resolveThird!: (v: string) => void;
  answers["Desk.ChatPrompt"] = () => new Promise<string>(r => { resolveThird = r; });
  send("already observed");
  await settle();

  entries = [...entries, { kind: "user", id: "u-third", ts_ms: Date.now(), text: "already observed", author: "owner" }];
  await poll();
  resolveThird(JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }));
  await settle();
  expect(status().text()).toBe("");
  expect(status().all().some(n => n.className === "interaction-status-action")).toBe(false);
 });
});

test("P1 #2: Press Enter serializes on the pane write queue with ChatPrompt, never erases a newer send's status, and bails if superseded before running", async () => {
 await withHeldPoll(async () => {
  await openChatMode(topicPage());
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  // Case A: Held Press Enter RPC serializes a subsequent ChatPrompt on inputQueue and never erases Send #2's Press Enter.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  let resolveEnter1!: () => void;
  answers["Desk.TerminalPressEnter"] = () => new Promise<void>(r => { resolveEnter1 = r; });

  send("first prompt");
  await settle();
  const enter1Btn = pressBtn()!;
  expect(enter1Btn).toBeDefined();

  // Click Press Enter #1 -> Desk.TerminalPressEnter is now in flight and holds the pane write queue.
  enter1Btn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);

  // Submit Send #2 while Enter #1 is still in flight -> ChatPrompt #2 MUST wait for Enter #1!
  send("second prompt");
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatPrompt")).toHaveLength(1);

  // Release Enter #1 -> now ChatPrompt #2 runs, returns unsubmitted, and shows Send #2's Press Enter intact!
  resolveEnter1();
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatPrompt")).toHaveLength(2);
  expect(pressBtn()).toBeDefined();
  expect(status().text()).toContain("Waiting for Enter in terminal");

  // Case B: Already-queued Enter #2 runs strictly BEFORE a later Send #3 (never dropped),
  // while a stale click after Send #3 has already superseded it writes no CR.
  const order: string[] = [];
  const origPrompt = answers["Desk.ChatPrompt"]!;
  answers["Desk.ChatPrompt"] = (...args: unknown[]) => { order.push(`prompt:${String(args[1])}`); return origPrompt(...args); };
  answers["Desk.TerminalPressEnter"] = () => { order.push("input:\r"); return undefined; };
  const enter2Btn = pressBtn()!;
  // Queue Enter #2 and immediately enqueue Send #3 behind it: Enter #2 must run first!
  enter2Btn.click();
  send("third prompt");
  await settle();
  expect(order).toEqual(["input:\r", "prompt:third prompt"]);
  expect(pressBtn()).toBeDefined();

  // A stale click on Enter #3's button AFTER Send #4 already superseded it must bail without writing CR.
  const staleEnter3Btn = pressBtn()!;
  order.length = 0;
  send("fourth prompt");
  staleEnter3Btn.click();
  await settle();
  expect(order).toEqual(["prompt:fourth prompt"]);
 });
});

test("P1 #1 cold Chat view never offers Press Enter when prompt is sent before first transcript snapshot", async () => {
 await withHeldPoll(async () => {
  let resolveFirstTranscript!: (v: string) => void;
  let resolvePrompt!: (v: string) => void;
  stored.set("chat.ompOpensIn", "chat");
  answers = {
   "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: "p-cold-842", name: "herdr-app", harness: "omp", heading: "herdr-app", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [TOPIC] }),
   "Desk.TopicsAvailable": () => true,
   "Desk.PaneMuted": () => false,
   "Desk.TopicTranscript": () => topicPage(),
   "Desk.ChatTranscript": () => new Promise<string>(r => { resolveFirstTranscript = r; }),
   "Desk.SavedPrompts": () => [{ id: "p1", nickname: "Standup", text: "Post the daily standup" }],
   "Desk.ChatPrompt": () => new Promise<string>(r => { resolvePrompt = r; }),
   "Desk.TerminalPressEnter": () => undefined,
  };
  const coldTarget = { machineID: "m1", session: "", paneID: "p-cold-842" } as unknown as AgentTarget;
  await page.selectInteraction(coldTarget);
  await settle();

  // Send while the initial transcript snapshot has not landed yet (this.chat === null).
  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = "cold prompt";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(0);

  // First transcript snapshot lands already containing the prompt, then ChatPrompt returns needsEnter.
  resolveFirstTranscript(topicPage({ entries: [{ kind: "user", id: "u-cold", ts_ms: Date.now(), text: "cold prompt", author: "owner" }] }));
  await settle();
  resolvePrompt(JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }));
  await settle();

  const status = doc.body.all().find(n => n.className === "interaction-status")!;
  expect(status.text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(status.all().some(n => n.className === "interaction-status-action")).toBe(false);
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);
 });
});

test("P1 #2 session rollover during in-flight ChatPrompt does not suppress delivery receipt", async () => {
 await withHeldPoll(async poll => {
  let sessionID = "s1";
  await openChatMode(() => topicPage({ session_id: sessionID }));
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;

  // Case A: Session rollover during in-flight ChatPrompt returning needsEnter shows quiet Terminal guidance (never suppressed, never blind Press Enter).
  let resolveNeedsEnter!: (v: string) => void;
  answers["Desk.ChatPrompt"] = () => new Promise<string>(r => { resolveNeedsEnter = r; });
  send("rollover enter prompt");
  await settle();

  sessionID = "s2";
  await poll();
  resolveNeedsEnter(JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }));
  await settle();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(status().all().some(n => n.className === "interaction-status-action")).toBe(false);

  // Case B: Session rollover during in-flight ChatPrompt returning written_to_pty still surfaces its unconfirmed notice.
  let resolveWritten!: (v: string) => void;
  answers["Desk.ChatPrompt"] = () => new Promise<string>(r => { resolveWritten = r; });
  send("rollover written prompt");
  await settle();

  sessionID = "s3";
  await poll();
  resolveWritten(JSON.stringify({ delivery: "written_to_pty", note: "Sent to terminal; agent submission not verified" }));
  await settle();
  expect(status().text()).toBe("Sent to terminal; agent submission not verified");
 });
});

test("P2 #845 streamless Enter failure blocks queued subsequent ChatPrompt and surfaces error", async () => {
 await withHeldPoll(async () => {
  await openChatMode(topicPage());
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  // Case A: Held streamless Enter rejects while Send #2 is queued behind it on inputQueue.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  let rejectEnter!: (err: Error) => void;
  answers["Desk.TerminalPressEnter"] = () => new Promise<void>((_res, rej) => { rejectEnter = rej; });

  send("first prompt");
  await settle();
  const enterBtn = pressBtn()!;
  expect(enterBtn).toBeDefined();

  enterBtn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);

  // Start Send #2 while streamless Enter #1 is still in flight (clears Send #1's status and waits on inputQueue).
  send("queued after failed enter");
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatPrompt")).toHaveLength(1);

  // Reject streamless Enter #1 -> must mark inputFailed and refuse queued Send #2 cleanly, restoring its draft!
  rejectEnter(new Error("relay down"));
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatPrompt")).toHaveLength(1);
  expect(status().text()).toBe("An earlier key send failed. Reconnect before sending again.");
  expect(doc.body.all().find(n => n.tagName === "textarea")!.value).toBe("queued after failed enter");

  // Case B: Standalone streamless Enter rejection surfaces the error immediately and blocks a later send.
  page.closeInteraction();
  calls = [];
  await openChatMode(topicPage());
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => Promise.reject(new Error("relay down"));

  send("solo prompt");
  await settle();
  pressBtn()!.click();
  await settle();
  expect(status().text()).toBe("relay down Reconnect before typing again.");

  send("blocked follow-up");
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatPrompt")).toHaveLength(1);
  expect(status().text()).toBe("An earlier key send failed. Reconnect before sending again.");
 });
});

test("P1 #1 streamed Press Enter failing after terminal stream reconnect withdraws button without poisoning new stream", async () => {
 const realOpen = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };
 try {
  await withHeldPoll(async () => {
   await openChatMode(topicPage());
   const startedStreams: string[] = [];
   answers["Desk.StartTerminal"] = (_token: unknown, streamID: unknown) => { startedStreams.push(String(streamID)); };
   answers["Desk.StopTerminal"] = () => undefined;
   answers["Desk.ResizeTerminal"] = () => undefined;
   answers["Desk.TerminalHistory"] = () => JSON.stringify({ lines: [], before: "" });

   // Open Terminal once so a real terminal stream (stream1) is mounted and ready, then return to Chat.
   doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
   await settle();
   expect(startedStreams).toHaveLength(1);
   const stream1 = startedStreams[0]!;
   const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);

   doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
   await settle();

   const send = (text: string) => {
    const input = doc.body.all().find(n => n.tagName === "textarea")!;
    input.value = text;
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
   };
   const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
   const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

   answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
   let rejectEnter!: (err: Error) => void;
   answers["Desk.TerminalPressEnter"] = () => new Promise<void>((_res, rej) => { rejectEnter = rej; });

   send("prompt needing enter");
   await settle();
   const enterBtn = pressBtn()!;
   expect(enterBtn).toBeDefined();

   // Click Press Enter -> dispatches stream-bound fenced Desk.TerminalPressEnter(stream1) while stream1 is open.
   enterBtn.click();
   await settle();
   const inputCalls = calls.filter(c => c.method === "Desk.TerminalPressEnter");
   expect(inputCalls).toHaveLength(1);
   expect(inputCalls[0]!.args.slice(1)).toEqual([stream1]);

   // Terminal stream reconnects to a replacement stream (stream2) while stream1's Enter write is still in flight.
   emit("terminal:changed", { token, streamID: stream1, error: "slow reader", reconnect: true });
   await settle();
   expect(startedStreams).toHaveLength(2);
   expect(startedStreams[1]).not.toBe(stream1);

   // Old stream1's Enter RPC rejects -> must withdraw Press Enter (never re-enable it!), show guidance,
   // and keep the replacement stream healthy (not marked inputFailed).
   rejectEnter(new Error("stream closed"));
   await settle();
   expect(pressBtn()).toBeUndefined();
   expect(status().text()).toBe("Couldn't confirm Enter — check Terminal before sending again.");

   // Replacement stream is NOT poisoned: a subsequent ChatPrompt dispatches normally.
   answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "submitted" });
   send("follow-up on healthy stream");
   await settle();
   expect(calls.filter(c => c.method === "Desk.ChatPrompt")).toHaveLength(2);
   expect(status().text()).not.toContain("An earlier key send failed");
  });
 } finally {
  Terminal.prototype.open = realOpen;
 }
});

test("P1 #2 needsEnter before session rollover downgrades Press Enter to Terminal guidance instead of erasing it", async () => {
 await withHeldPoll(async poll => {
  let sessionID = "s1";
  await openChatMode(() => topicPage({ session_id: sessionID }));
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  send("needs enter before rollover");
  await settle();
  expect(pressBtn()).toBeDefined();

  // Session rolls over while Press Enter is still live -> downgrade in place, never erase footer!
  sessionID = "s2";
  await poll();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);
 });
});

test("P1 #2 submitted arriving after session rollover shows Accepted by agent footer receipt instead of silence", async () => {
 await withHeldPoll(async poll => {
  let sessionID = "s1";
  await openChatMode(() => topicPage({ session_id: sessionID }));
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;

  // Case A: ChatPrompt resolves submitted AFTER session rollover dropped its outbox bubble.
  let resolveSubmitted!: (v: string) => void;
  answers["Desk.ChatPrompt"] = () => new Promise<string>(r => { resolveSubmitted = r; });
  send("submitted across rollover");
  await settle();

  sessionID = "s2";
  await poll();
  resolveSubmitted(JSON.stringify({ delivery: "submitted" }));
  await settle();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(0);
  expect(status().text()).toBe("Accepted by agent");
  expect(status().all().some(n => n.className === "interaction-status-action")).toBe(false);

  // Case B: ChatPrompt resolves submitted BEFORE session rollover removes its unmatched outbox bubble.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "submitted" });
  send("submitted before rollover");
  await settle();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(1);
  expect(status().text()).toBe("");

  sessionID = "s3";
  await poll();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(0);
  expect(status().text()).toBe("Accepted by agent");
 });
});

test("P1 #1 transient transcript read error before rollover does not erase Accepted by agent receipt", async () => {
 await withHeldPoll(async poll => {
  let sessionID = "s1";
  let failRead = false;
  await openChatMode(() => {
   if (failRead) throw new Error("relay hiccup");
   return topicPage({ session_id: sessionID });
  });
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "submitted" });
  send("confirmed before transient failure");
  await settle();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(1);
  expect(status().text()).toBe("");

  // Transient transcript read failure displays the read error without erasing the pending send.
  failRead = true;
  await poll();
  expect(status().text()).toContain("relay hiccup");

  // Next poll succeeds in a new session (rollover): clears the read error AND shows Accepted by agent!
  failRead = false;
  sessionID = "s2";
  await poll();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(0);
  expect(status().text()).toBe("Accepted by agent");
 });
});

test("P1 #2 rollover while Enter is in flight shows Sending Enter and ack shows Enter sent to terminal", async () => {
 await withHeldPoll(async poll => {
  let sessionID = "s1";
  await openChatMode(() => topicPage({ session_id: sessionID }));
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  let resolveEnter!: () => void;
  answers["Desk.TerminalPressEnter"] = () => new Promise<void>(r => { resolveEnter = r; });

  send("prompt needing enter");
  await settle();
  pressBtn()!.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);

  // Session rolls over while the dispatched CR is still awaiting its ack: must say Sending Enter, never Waiting for Enter.
  sessionID = "s2";
  await poll();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Sending Enter — check Terminal");

  // Dispatched CR acknowledges after rollover: keep confirmation in footer instead of going blank.
  resolveEnter();
  await settle();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Enter sent to terminal — check Terminal");
 });
});

test("P2 #880 queued Enter canceled before dispatch re-enables Press Enter when typing permission returns", async () => {
 await withHeldPoll(async () => {
  const access = { endpoint: { hostID: "h1" }, guestID: "" };
  const ownerTarget = { machineID: "owner:h1", session: "", paneID: "p-owner-880" } as unknown as AgentTarget;
  stored.set("chat.ompOpensIn", "chat");
  answers = {
   "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: "p-owner-880", name: "herdr-app", harness: "omp", heading: "herdr-app", group: "idle", status: "idle", guest: true, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
   "Desk.TopicsAvailable": () => false,
   "Desk.PaneMuted": () => false,
   "Desk.ChatTranscript": () => topicPage({ session_id: "s-owner-880" }),
   "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
   "Desk.State": () => ({ phase: "connected", guest: { access, features: { gram: false }, ownerScope: "terminal" } }),
   "Desk.SavedPrompts": () => [],
   "Desk.ChatPrompt": () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }),
   "Desk.TerminalPressEnter": () => undefined,
  };
  await page.selectInteraction(ownerTarget);
  await settle();

  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = "owner prompt";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();

  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
  const enterBtn = pressBtn()!;
  expect(enterBtn).toBeDefined();
  expect(enterBtn.disabled).toBe(false);

  // Click Press Enter and narrow to chat-only scope before the queued task dispatches Desk.TerminalInput.
  enterBtn.click();
  emit("state:changed", { phase: "connected", guest: { access, features: { gram: false }, ownerScope: "chat" } });
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);

  // Typing permission returns: Press Enter is restored and enabled, and clicking it dispatches CR.
  emit("state:changed", { phase: "connected", guest: { access, features: { gram: false }, ownerScope: "terminal" } });
  await settle();
  const restored = pressBtn()!;
  expect(restored).toBeDefined();
  expect(restored.disabled).toBe(false);
  restored.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")[0]!.args.slice(1)).toEqual([""]);
 });
});

test("P1 #1 same-session poll keeps Press Enter button mounted and focused without swallowing clicks", async () => {
 await withHeldPoll(async poll => {
  await openChatMode(topicPage());
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => undefined;

  const input = doc.body.all().find(n => n.tagName === "textarea")!;
  input.value = "keep button stable";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();

  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
  const btnBefore = pressBtn()!;
  expect(btnBefore).toBeDefined();
  btnBefore.focus();
  expect(doc.activeElement).toBe(btnBefore);
  expect(btnBefore.inserted).toBe(1);

  // Same-session poll while prompt is still unmatched must reuse the exact mounted button node.
  await poll();
  expect(pressBtn()).toBe(btnBefore);
  expect(btnBefore.inserted).toBe(1);
  expect(btnBefore.connected()).toBe(true);
  expect(doc.activeElement).toBe(btnBefore);

  // Clicking the retained button dispatches CR once.
  btnBefore.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")[0]!.args.slice(1)).toEqual([""]);
 });
});

test("P1 #2 relay reconnect backoff and recovery never erases Press Enter or rolled-over Accepted by agent receipt", async () => {
 const win = G.window as { setTimeout: (run: () => void, ms?: number) => unknown };
 const realTimeout = win.setTimeout;
 let heldPoll: (() => void) | null = null;
 win.setTimeout = (run, ms) => { if (ms === 3_000 || ms === 30_000) { heldPoll = run; return 0; } return realTimeout(run, ms); };
 try {
  let sessionID = "s-owner-891-a";
  const access = { endpoint: { hostID: "h2" }, guestID: "" };
  const ownerTarget = { machineID: "owner:h2", session: "", paneID: "p-owner-891" } as unknown as AgentTarget;
  stored.set("chat.ompOpensIn", "chat");
  answers = {
   "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: "p-owner-891", name: "herdr-app", harness: "omp", heading: "herdr-app", group: "idle", status: "idle", guest: true, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
   "Desk.TopicsAvailable": () => false,
   "Desk.PaneMuted": () => false,
   "Desk.ChatTranscript": () => topicPage({ session_id: sessionID }),
   "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
   "Desk.State": () => ({ phase: "connected", guest: { access, features: { gram: false }, ownerScope: "terminal" } }),
   "Desk.SavedPrompts": () => [],
   "Desk.TerminalPressEnter": () => undefined,
  };
  await page.selectInteraction(ownerTarget);
  await settle();

  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  // Case A (no rollover): relay backoff + recovery keeps pending Press Enter action intact.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  send("needs enter across reconnect");
  await settle();
  expect(pressBtn()).toBeDefined();

  emit("state:changed", { phase: "connected", guest: { access, availability: "reconnecting", features: { gram: false }, ownerScope: "terminal" } });
  await settle();
  expect(status().text()).toBe("Reconnecting…");
  expect(pressBtn()).toBeUndefined();

  emit("state:changed", { phase: "connected", guest: { access, availability: "running", features: { gram: false }, ownerScope: "terminal" } });
  await settle();
  const restoredBtn = pressBtn()!;
  expect(restoredBtn).toBeDefined();
  expect(restoredBtn.disabled).toBe(false);
  restoredBtn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);

  // Case B (with rollover): submitted bubble -> relay backoff -> recovery poll in new session shows Accepted by agent.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "submitted" });
  send("submitted across reconnect rollover");
  await settle();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(2);

  emit("state:changed", { phase: "connected", guest: { access, availability: "reconnecting", features: { gram: false }, ownerScope: "terminal" } });
  await settle();
  expect(status().text()).toBe("Reconnecting…");

  sessionID = "s-owner-891-b";
  const runPoll = heldPoll!;
  heldPoll = null;
  runPoll();
  await settle();
  expect(doc.body.all().filter(n => n.className === "chat-send-receipt")).toHaveLength(0);
  expect(status().text()).toBe("Accepted by agent");
 } finally {
  win.setTimeout = realTimeout;
 }
});

test("P1 #1 1049: cursor_expired disarms Press Enter synchronously before newest-page reload returns and keeps late needsEnter disarmed until reload succeeds", async () => {
 await withHeldPoll(async poll => {
  let expireAfter = false;
  let newestReload: PromiseWithResolvers<string> | null = null;
  const session = "s-1049-cursor-a";
  await openChatMode((_token: unknown, after: unknown) => {
   if (expireAfter && after) return Promise.reject(new Error(EXPIRED));
   if (newestReload && !after) return newestReload.promise;
   return topicPage({ session_id: session, after: "a1" });
  });

  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => undefined;

  // Send #1 arms Press Enter in session A.
  send("prompt before expiry");
  await settle();
  const armedBtn = pressBtn()!;
  expect(armedBtn).toBeDefined();

  // Next poll hits cursor_expired and holds the replacement newest-page read in flight.
  expireAfter = true;
  newestReload = Promise.withResolvers<string>();
  await poll();

  // Press Enter MUST disarm synchronously BEFORE the replacement newest-page read resolves.
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  armedBtn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);

  // A new send staged while the replacement newest-page read is still in flight stays disarmed too.
  send("late prompt while reload pending");
  await settle();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");

  // If the replacement newest-page read fails, recoveryBaselineExpired stays set.
  newestReload.reject(new Error("herdr: unavailable: reconnecting"));
  newestReload = null;
  await settle();
  expect(pressBtn()).toBeUndefined();

  // A send staged after the failed reload also inherits recoveryInvalidated.
  send("prompt after failed reload");
  await settle();
  expect(pressBtn()).toBeUndefined();

  // Once a live newest-page reload finally succeeds (even in the same session), previously
  // invalidated sends stay disarmed, while a fresh send staged afterwards can arm Press Enter.
  expireAfter = false;
  await poll();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");

  send("fresh prompt after verified reload");
  await settle();
  const freshBtn = pressBtn()!;
  expect(freshBtn).toBeDefined();
  expect(status().text()).toContain("Waiting for Enter in terminal");
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);
 });
});

test("P1 #2 1049: identical-text unresolved sends never arm Press Enter before or after a single echo arrives in Chat", async () => {
 await withHeldPoll(async poll => {
  let entries: Record<string, unknown>[] = [];
  await openChatMode(() => topicPage({ session_id: "s-1049-dup", entries }));

  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  // Send #1 stays unconfirmed in outgoing.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", note: "Sent to terminal; agent submission not verified" });
  answers["Desk.TerminalPressEnter"] = () => undefined;
  send("run tests");
  await settle();

  // Send #2 has the exact same normalized text and receives needsEnter -> must NOT arm Press Enter!
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  send("  run tests  ");
  await settle();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");

  // A single echo arrives in Chat (e.g. Send #2 submitted from Terminal; FIFO reconciles Send #1).
  // Send #2 must STILL have zero armed Press Enter buttons and direct the user to Terminal.
  entries = [{ kind: "user", id: "u-dup-1", ts_ms: Date.now(), text: "run tests", author: "owner" }];
  await poll();
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);

  // Once the second echo lands too, Send #2 clears, and a later unambiguous send can arm Press Enter.
  entries = [...entries, { kind: "user", id: "u-dup-2", ts_ms: Date.now() + 1, text: "run tests", author: "owner" }];
  await poll();
  expect(status().text()).toBe("");
  expect(pressBtn()).toBeUndefined();

  send("run tests");
  await settle();
  expect(pressBtn()).toBeDefined();
  expect(status().text()).toContain("Waiting for Enter in terminal");
 });
});

test("P1 917: superseded cursor_expired after owner-web delta read disarms Press Enter and reloads newest page", async () => {
 await withHeldPoll(async poll => {
  let scheduledRead: PromiseWithResolvers<string> | null = null;
  let newestReload: PromiseWithResolvers<string> | null = null;
  let holdScheduledOnce = false;
  let newestReadCount = 0;
  let currentSession = "s-917-a";

  await openPage(
   "chat",
   topicPage(),
   (_token: unknown, after: unknown) => {
    if (!after) {
     newestReadCount++;
     if (newestReload) return newestReload.promise;
     return topicPage({ session_id: currentSession, after: "a1" });
    }
    if (holdScheduledOnce) {
     holdScheduledOnce = false;
     scheduledRead = Promise.withResolvers<string>();
     return scheduledRead.promise;
    }
    // Send-triggered delta read lands in the current session.
    return topicPage({ session_id: currentSession, after: currentSession === "s-917-a" ? "a2" : "b2" });
   },
   { guest: true, guestSelf: "", topicSessions: [] },
   {
    "Desk.TopicsAvailable": () => false,
    "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
    "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ownerScope: "terminal" } }),
   },
  );

  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => undefined;

  // Fire the scheduled delta poll and hold it in flight.
  holdScheduledOnce = true;
  await poll();
  expect(scheduledRead).not.toBeNull();

  // Owner-web send arms Press Enter and triggers a newer delta read that lands in session A
  // (advancing chatLandedPoll past the held scheduled poll without resetting the baseline).
  send("prompt in session A");
  await settle();
  const armedBtn = pressBtn()!;
  expect(armedBtn).toBeDefined();

  // Now the pane moves to session B and the superseded scheduled poll returns cursor_expired.
  newestReload = Promise.withResolvers<string>();
  const newestBefore = newestReadCount;
  scheduledRead!.reject(new Error(EXPIRED));
  await settle();

  // Press Enter MUST disarm synchronously, dispatch 0 carriage returns, and start a newest-page reload.
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(newestReadCount).toBe(newestBefore + 1);
  armedBtn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);

  // Once the replacement newest-page read lands in session B, a fresh send can arm Press Enter.
  currentSession = "s-917-b";
  newestReload.resolve(topicPage({ session_id: "s-917-b", after: "b1" }));
  newestReload = null;
  await settle();
  expect(pressBtn()).toBeUndefined();

  send("fresh prompt in session B");
  await settle();
  expect(pressBtn()).toBeDefined();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);
 });
});

test("P1 919: same-session Refresh landing the same cursor does not mask superseded cursor_expired", async () => {
 await withHeldPoll(async poll => {
  let scheduledRead: PromiseWithResolvers<string> | null = null;
  let newestReload: PromiseWithResolvers<string> | null = null;
  let holdScheduledOnce = false;
  let newestReadCount = 0;
  let currentSession = "s-919-a";

  await openPage(
   "chat",
   topicPage(),
   (_token: unknown, after: unknown) => {
    if (!after) {
     newestReadCount++;
     if (newestReload) return newestReload.promise;
     return topicPage({ session_id: currentSession, after: currentSession === "s-919-a" ? "a1" : "b1" });
    }
    if (holdScheduledOnce) {
     holdScheduledOnce = false;
     scheduledRead = Promise.withResolvers<string>();
     return scheduledRead.promise;
    }
    // Follow-up delta read lands in the current session with the same cursor.
    return topicPage({ session_id: currentSession, after: currentSession === "s-919-a" ? "a1" : "b1" });
   },
   { guest: true, guestSelf: "", topicSessions: [] },
   {
    "Desk.TopicsAvailable": () => false,
    "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
    "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ownerScope: "terminal" } }),
   },
  );

  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => undefined;

  // Hold a scheduled delta read of cursor a1 in session A.
  holdScheduledOnce = true;
  await poll();
  expect(scheduledRead).not.toBeNull();

  // Refresh lands the newest page in session A with the same cursor a1.
  refreshButton().click();
  await settle();

  // Owner-web send arms Press Enter, and its follow-up delta also lands in session A.
  send("prompt in session A");
  await settle();
  const armedBtn = pressBtn()!;
  expect(armedBtn).toBeDefined();

  // Roll over to session B and fail the held read of a1 with cursor_expired.
  newestReload = Promise.withResolvers<string>();
  const newestBefore = newestReadCount;
  scheduledRead!.reject(new Error(EXPIRED));
  await settle();

  // Press Enter MUST disarm synchronously, dispatch 0 CR writes, and start a newest-page reload.
  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(newestReadCount).toBe(newestBefore + 1);
  armedBtn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);

  // Once the replacement newest-page reload lands in session B, old send stays disarmed and a
  // fresh send in session B can arm Press Enter.
  currentSession = "s-919-b";
  newestReload.resolve(topicPage({ session_id: "s-919-b", after: "b1" }));
  newestReload = null;
  await settle();
  expect(pressBtn()).toBeUndefined();

  send("fresh prompt in session B");
  await settle();
  expect(pressBtn()).toBeDefined();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);
 });
});

test("P1 919: same-session Refresh with newer cursor still disarms armed Press Enter on superseded cursor_expired and cross-session Refresh keeps new session armed", async () => {
 await withHeldPoll(async poll => {
  let scheduledRead: PromiseWithResolvers<string> | null = null;
  let newestReload: PromiseWithResolvers<string> | null = null;
  let holdScheduledOnce = false;
  let newestReadCount = 0;
  let currentSession = "s-919-c";
  let refreshAfter = "a1";

  await openPage(
   "chat",
   topicPage(),
   (_token: unknown, after: unknown) => {
    if (!after) {
     newestReadCount++;
     if (newestReload) return newestReload.promise;
     return topicPage({ session_id: currentSession, after: refreshAfter });
    }
    if (holdScheduledOnce) {
     holdScheduledOnce = false;
     scheduledRead = Promise.withResolvers<string>();
     return scheduledRead.promise;
    }
    return topicPage({ session_id: currentSession, after: refreshAfter });
   },
   { guest: true, guestSelf: "", topicSessions: [] },
   {
    "Desk.TopicsAvailable": () => false,
    "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
    "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ownerScope: "terminal" } }),
   },
  );

  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const pressBtn = () => status().all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  answers["Desk.TerminalPressEnter"] = () => undefined;

  // 1) Hold scheduled read of a1; same-session Refresh moves cursor to a2; send arms Press Enter.
  holdScheduledOnce = true;
  await poll();
  const heldA1 = scheduledRead!;
  scheduledRead = null;

  refreshAfter = "a2";
  refreshButton().click();
  await settle();

  send("prompt after same-session refresh to a2");
  await settle();
  const armedBtn = pressBtn()!;
  expect(armedBtn).toBeDefined();

  // Held a1 returns cursor_expired -> must still disarm and reload because an outbox send depends on session A.
  newestReload = Promise.withResolvers<string>();
  const newestBefore = newestReadCount;
  heldA1.reject(new Error(EXPIRED));
  await settle();

  expect(pressBtn()).toBeUndefined();
  expect(status().text()).toBe("Waiting for Enter in terminal — check Terminal");
  expect(newestReadCount).toBe(newestBefore + 1);
  armedBtn.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(0);

  // Land reload in session C (same session) then hold a scheduled read in C before rolling to D via Refresh.
  newestReload.resolve(topicPage({ session_id: currentSession, after: "a3" }));
  newestReload = null;
  await settle();

  holdScheduledOnce = true;
  await poll();
  const heldSessionC = scheduledRead!;
  scheduledRead = null;

  // 2) Cross-session Refresh lands session D; fresh send arms Press Enter in D.
  currentSession = "s-919-d";
  refreshAfter = "d1";
  refreshButton().click();
  await settle();

  send("prompt in session D");
  await settle();
  expect(pressBtn()).toBeDefined();

  // Stale session C cursor_expired must NOT disarm session D's send or trigger an extra reload.
  const newestBeforeStaleC = newestReadCount;
  heldSessionC.reject(new Error(EXPIRED));
  await settle();
  expect(pressBtn()).toBeDefined();
  expect(newestReadCount).toBe(newestBeforeStaleC);
 });
});

test("floating glass agent header places mode switcher inside .interaction-toolbar with bare title and tracks find/topics state", async () => {
 await openChat({}, { entries: [GITMOOT, ownerPrompt("u1", "Hello"), reply("r1", "Hi")] });
 const toolbar = doc.body.all().find(n => n.classList.contains("interaction-toolbar"))!;
 const back = doc.body.all().find(n => n.classList.contains("pane-back"))!;
 const titleBlock = doc.body.all().find(n => n.classList.contains("pane-title-block"))!;
 const findBar = doc.body.all().find(n => n.classList.contains("pane-find"))!;
 const modes = doc.body.all().find(n => n.classList.contains("chat-terminal-switch"))!;
 const capsule = doc.body.all().find(n => n.classList.contains("pane-header-capsule"))!;

 expect(toolbar).toBeDefined();
 expect(modes.parent).toBe(toolbar);
 expect(back.classList.contains("glass")).toBe(true);
 expect(back.classList.contains("glass-pill")).toBe(true);
 expect(back.getAttribute("data-glass-lens")).toBe("");
 expect(findBar.classList.contains("glass")).toBe(true);
 expect(findBar.classList.contains("glass-pill")).toBe(true);
 expect(findBar.getAttribute("data-glass-lens")).toBe("");
 expect(modes.classList.contains("glass")).toBe(true);
 expect(modes.classList.contains("glass-pill")).toBe(true);
 expect(modes.getAttribute("data-glass-lens")).toBe("");
 expect(capsule.classList.contains("glass")).toBe(true);
 // Bare title: no glass pill around agent title/status.
 expect(titleBlock.classList.contains("glass")).toBe(false);

 // Opening and closing Find sets data-find-open on the toolbar without mutating modes.hidden.
 const searchToggle = capsule.all().find(n => n.getAttribute("aria-label") === "Search")!;
 searchToggle.click();
 expect(toolbar.dataset.findOpen).toBe("true");
 expect(findBar.hidden).toBe(false);
 expect(modes.hidden).toBe(false);
 searchToggle.click();
 expect(toolbar.dataset.findOpen).toBe("false");
 expect(findBar.hidden).toBe(true);
});

test("previous-prompt arrow targets prompts obscured under the floating header and lands below it", async () => {
 const live = {
  entries: [
   GITMOOT,
   ownerPrompt("u1", "Earlier prompt", { origin: "mine" }),
   reply("r1", "Reply 1"),
   ownerPrompt("u2", "Covered prompt", { origin: "mine" }),
   reply("r2", "Reply 2"),
  ],
 };
 const { scroll, jump } = await openChat({}, live);
 const toolbar = doc.body.all().find(n => n.classList.contains("interaction-toolbar"))!;
 Object.defineProperty(toolbar, "offsetHeight", { configurable: true, get: () => 56 });

 // layOut sets scrollTop=2400: u1 is at 600, u2 is at 2420 (y=+20, hidden under the 56px floating header).
 layOut(scroll, { u1: 600, r1: 700, u2: 2420, r2: 2520 });
 expect(jump.hidden).toBe(false);

 // Clicking the up arrow selects u2 (not skipping to u1!) and lands 12px below the 56px header.
 jump.click();
 await settle();
 expect(scroll.scrollTop).toBe(2420 - 12 - 56);
});

// ---- Post-merge review of #953 (P1s and P2s) ----

const bodyNode = () => doc.body.all().find(n => n.className === "interaction-body")!;
const toolbarNode = () => doc.body.all().find(n => n.className === "interaction-toolbar")!;
const composerInput = () => doc.body.all().find(n => n.className === "topic-composer-slot")?.all().find(n => n.tagName === "textarea");
/** Ctrl+Alt+T as the window's keydown listener sees it. */
function foldKeyPress() {
 doc.body.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "t", code: "KeyT", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, repeat: false }));
}
const terminalButton = () => doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!;
/** Terminal mode without xterm's real DOM (the fake document has no fragments): its open does nothing. */
async function withoutTerminalDom(body: () => Promise<void>) {
 for (const method of ["StartTerminal", "StopTerminal", "ResizeTerminal"]) answers[`Desk.${method}`] = () => undefined;
 answers["Desk.TerminalHistory"] = () => JSON.stringify({ lines: [], before: "" });
 const real = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };
 try { await body(); } finally { Terminal.prototype.open = real; }
}

test("toggling the Topics sidebar leaves the Inbox poll timer running while Chat stays selected", async () => {
 const win = G.window as { setTimeout: (run: () => void, ms?: number) => unknown };
 const realSet = win.setTimeout, realClear = G.clearTimeout as (id: unknown) => void;
 const timers = new Map<number, () => void>();
 let next = 1000;
 win.setTimeout = (run, ms) => { if (ms === undefined || !CHAT_POLL_DELAYS.has(ms)) return realSet(run, ms); const id = next++; timers.set(id, run); return id; };
 G.clearTimeout = (id: unknown) => { if (typeof id === "number" && timers.delete(id)) return; realClear(id); };
 try {
  await openPage("chat", topicPage());
  expect(timers.size).toBe(1);
  await sidebarIs(true);
  expect(timers.size).toBe(1);
  await sidebarIs(false);
  expect(timers.size).toBe(1);
  // A real mode change still stops it: Terminal reads nothing.
  await withoutTerminalDom(async () => { terminalButton().click(); await settle(); });
  expect(timers.size).toBe(0);
  // The saved choice outlives the test: back to Chat.
  doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
  await settle();
 } finally { win.setTimeout = realSet; G.clearTimeout = realClear; }
});

test("the measured toolbar height is written where the sidebar and the topic's conversation both inherit it", async () => {
 await openPage("topics", topicPage());
 const toolbar = toolbarNode();
 toolbar.offsetHeight = 100;
 resized(toolbar);
 expect(sidebar().parentElement).toBe(toolbar.parentElement);
 expect(topicsContent().parentElement!.parentElement).toBe(toolbar.parentElement);
 expect(toolbar.parentElement!.style["--pane-header-inset"]).toBe("100px");
});

test("on a page the sidebar covers, choosing a topic or the draft puts the list away and focuses the composer; a wide page keeps it open", async () => {
 await openPage("topics", topicPage());
 overlayCSS = true;
 await sidebarIs(true);
 await openRow(TOPIC.title);
 expect([sidebar().dataset.open, topicsContent().hidden, !!composerInput() && doc.activeElement === composerInput()]).toEqual(["false", false, true]);
 // The list again, then New topic: the draft takes over the same way.
 await sidebarIs(true);
 expect(sidebar().dataset.open).toBe("true");
 labelled("New topic").click();
 await settle();
 expect([sidebar().dataset.open, topicsContent().hidden]).toEqual(["false", false]);
 // Wide: the sidebar stays beside the conversation.
 overlayCSS = false;
 await sidebarIs(true);
 await openRow(TOPIC.title);
 expect([sidebar().dataset.open, topicsContent().hidden]).toEqual(["true", false]);
});

test("shownChat does not report the Inbox while a topic covers it, and Prompt History is told when that changes", async () => {
 let told = 0;
 page.onShownChatChanged(() => { told++; });
 try {
  await openPage("topics", topicPage());
  expect(page.shownChat()?.paneID).toBe("p1");
  await openRow(TOPIC.title);
  expect(page.shownChat()).toBeNull();
  const afterCover = told;
  inboxRow().click();
  await settle();
  expect(page.shownChat()?.paneID).toBe("p1");
  expect(told).toBeGreaterThan(afterCover);
  // And back under a topic: not shown, and told.
  const afterUncover = told;
  await openRow(TOPIC.title);
  expect(page.shownChat()).toBeNull();
  expect(told).toBeGreaterThan(afterUncover);
 } finally { page.onShownChatChanged(() => {}); }
});

test("a late topic lookup does not navigate once the user chose the Inbox, another topic or a draft", async () => {
 const accepted = { kind: "topic_suggestion", id: "sg9", state: "accepted", title: "Later", reason: "", message_ids: [], topic_id: "t9", ts_ms: Date.now() - 500 };
 const lookup = async () => {
  await openPage("chat", topicPage(), () => topicPage({ entries: [accepted] }));
  await sidebarIs(true);
  const link = doc.body.all().find(n => n.className === "chat-suggestion-continued")!;
  link.click();
  await settle();
  return String(calls.filter(c => c.method === "Desk.OpenAgentView").at(-1)!.args[1]);
 };
 const arrives = (token: string) => emit("topics:changed", { token, topics: [
  { topic_id: "t1", title: TOPIC.title, state: "idle", turns: 1, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 },
  { topic_id: "t9", title: "Later", state: "idle", turns: 1, queued: 0, created_unix_ms: 2, last_activity_unix_ms: 2 }],
  offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 1000 });
 // Inbox chosen meanwhile.
 let token = await lookup();
 inboxRow().click(); await settle();
 arrives(token); await settle();
 expect([topicsContent().hidden, inboxRow().getAttribute("aria-current")]).toEqual([true, "true"]);
 // Another topic chosen meanwhile.
 page.closeInteraction();
 token = await lookup();
 await openRow(TOPIC.title);
 arrives(token); await settle();
 expect(topicsContent().all().some(n => n.className === "topic-chat" && n.text().includes("Later"))).toBe(false);
 expect(topicsContent().all().some(n => n.className === "topic-chat")).toBe(true);
 // A draft chosen meanwhile.
 page.closeInteraction();
 token = await lookup();
 labelled("New topic").click(); await settle();
 arrives(token); await settle();
 expect(topicsContent().all().some(n => n.className === "topic-chat")).toBe(false);
 expect(topicsContent().all().some(n => n.className.includes("topic-draft"))).toBe(true);
 // Left alone, the same late result opens the topic.
 page.closeInteraction();
 token = await lookup();
 arrives(token); await settle();
 expect(topicsContent().all().some(n => n.className === "topic-chat")).toBe(true);
});

test("when the agent stops offering Topics the page returns to a usable Inbox chat", async () => {
 const { token } = await openTopic();
 expect(bodyNode().dataset.topic).toBe("open");
 emit("topics:changed", { token, topics: [], offered: false, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 1000 });
 await settle();
 const chatSurface = bodyNode().all().find(n => n.className === "chat-surface")!;
 expect([topicsToggle().hidden, topicsContent().hidden, bodyNode().dataset.topic, !!chatSurface.inert, page.shownChat()?.paneID]).toEqual([true, true, undefined, false, "p1"]);
});

test("the Inbox row shows the board's activity from the moment the page opens", async () => {
 const board = { machineID: "m1", session: "default", board: { sections: [{ key: "working", label: "working", rows: [{ id: "p1", activity: "Read the report", statusSinceUnixMs: 1 }] }] } };
 page.interactionBoard(board as never);
 try {
  await openPage("topics", topicPage());
  expect(inboxRow().text()).toContain("Read the report");
 } finally { page.closeInteraction(); page.interactionBoard(null); }
});

test("Ctrl+Alt+T takes the Topics button's route: it toggles over Chat and opens Chat with the sidebar from Terminal", async () => {
 await openPage("chat", topicPage());
 await sidebarIs(false);
 foldKeyPress(); await settle();
 expect([sidebar().dataset.open, bodyNode().dataset.mode]).toEqual(["true", "chat"]);
 foldKeyPress(); await settle();
 expect(sidebar().dataset.open).toBe("false");
 await withoutTerminalDom(async () => {
  terminalButton().click(); await settle();
  expect(bodyNode().dataset.mode).toBe("terminal");
  foldKeyPress(); await settle();
  expect([sidebar().dataset.open, bodyNode().dataset.mode]).toEqual(["true", "chat"]);
 });
 await sidebarIs(false);
});

// ---- Navigation owner: one inboxVisible predicate, one navigation sequence, one overlay source ----

test("a phone's open Topics list hides the Inbox: it is not on screen for Prompt History until the list goes, nor after a resize into that layout", async () => {
 let told = 0;
 page.onShownChatChanged(() => { told++; });
 try {
  await openPage("chat", topicPage());
  overlayCSS = true;
  await sidebarIs(true);
  expect(page.shownChat()).toBeNull();
  const covered = told;
  await sidebarIs(false);
  expect(page.shownChat()?.paneID).toBe("p1");
  expect(told).toBeGreaterThan(covered);
  // Wide, the list sits beside the Inbox, which stays on screen; the window narrowing then covers it.
  overlayCSS = false;
  await sidebarIs(true);
  expect(page.shownChat()?.paneID).toBe("p1");
  const beforeResize = told;
  overlayCSS = true;
  resized(sidebar().parentElement as unknown as FakeElement);
  expect(page.shownChat()).toBeNull();
  expect(told).toBe(beforeResize + 1);
  overlayCSS = false;
  resized(sidebar().parentElement as unknown as FakeElement);
  expect(page.shownChat()?.paneID).toBe("p1");
  await sidebarIs(false);
 } finally { page.onShownChatChanged(() => {}); }
});

// ---- Post-merge review of herdrup #1136 (desktop preview.52 in the guest web) ----

const chatButton = () => doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!;

test("Chat again from Terminal with a topic open never tells Prompt History the Inbox is on screen", async () => {
 const seen: (string | undefined)[] = [];
 await openPage("chat", topicPage());
 overlayCSS = false;
 await sidebarIs(true);
 await openRow(TOPIC.title);
 await sidebarIs(false);
 await withoutTerminalDom(async () => {
  terminalButton().click(); await settle();
  page.onShownChatChanged(() => { seen.push(page.shownChat()?.paneID); });
  try {
   chatButton().click(); await settle();
  } finally { page.onShownChatChanged(() => {}); }
 });
 expect([bodyNode().dataset.mode, bodyNode().dataset.topic]).toEqual(["chat", "open"]);
 expect(seen.length).toBeGreaterThan(0);
 expect(seen.filter(id => id !== undefined)).toEqual([]);
});

test("a phone's open Topics list leaves the conversation and its composer under it untouchable; beside it (wide) they stay live", async () => {
 await openPage("chat", topicPage());
 overlayCSS = true;
 await sidebarIs(true);
 expect(!!bodyNode().inert).toBe(true);
 await sidebarIs(false);
 expect(!!bodyNode().inert).toBe(false);
 overlayCSS = false;
 await sidebarIs(true);
 expect(!!bodyNode().inert).toBe(false);
 // The window narrowing under the open list covers the conversation; widening frees it.
 overlayCSS = true;
 resized(sidebar().parentElement as unknown as FakeElement);
 expect(!!bodyNode().inert).toBe(true);
 overlayCSS = false;
 resized(sidebar().parentElement as unknown as FakeElement);
 expect(!!bodyNode().inert).toBe(false);
 await sidebarIs(false);
});

test("a phone's Topics list coming over the Inbox ends what could act from under it: Saved Prompts and dictation", async () => {
 await openPage("chat", topicPage());
 await sidebarIs(false);
 overlayCSS = true;
 const promptsButton = () => bodyNode().all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Saved prompts")!;
 const standup = () => doc.body.all().find(n => n.getAttribute("role") === "menuitem" && n.dataset.label === "Standup");
 const prompted = () => calls.filter(c => c.method === "Desk.ChatPrompt").length;
 const before = prompted();
 // An open menu closes as the list comes over it.
 promptsButton().click(); await settle();
 expect(standup()?.shown()).toBe(true);
 await sidebarIs(true);
 expect(standup()?.shown() ?? false).toBe(false);
 await sidebarIs(false);
 // A lookup still out when the list comes opens nothing after it.
 const lookup = Promise.withResolvers<unknown>();
 answers["Desk.SavedPrompts"] = () => lookup.promise;
 promptsButton().click(); await settle();
 await sidebarIs(true);
 lookup.resolve([{ id: "p1", nickname: "Standup", text: "Post the daily standup" }]); await settle();
 expect(standup()?.shown() ?? false).toBe(false);
 await sidebarIs(false);
 expect(prompted()).toBe(before);
 // A running dictation stops (its Stop is out of reach); its words stay in the field.
 const input = bodyNode().all().find(n => n.tagName === "textarea")!;
 const dictation = await dictate(bodyNode());
 emit("dictation:changed", { token: dictation, state: "recording", text: "Inbox words" });
 await settle();
 await sidebarIs(true);
 expect(calls.filter(c => c.method === "Dictation.Stop").map(c => c.args[0])).toEqual([dictation]);
 expect(input.value).toBe("Inbox words");
 await sidebarIs(false);
});

test("a Save prompt form being filled in stays, with its text, when the window narrows under the open Topics list", async () => {
 await openPage("chat", topicPage());
 overlayCSS = false;
 await sidebarIs(true);
 bodyNode().all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Saved prompts")!.click();
 await settle();
 doc.body.all().find(n => n.getAttribute("role") === "menuitem" && n.dataset.label === "Save new prompt…")!.click();
 await settle();
 const form = () => doc.body.all().find(n => n.className.includes("save-prompt-dialog"));
 const field = (id: string) => form()?.all().find(n => n.id === id);
 expect(form()).toBeDefined();
 field("save-prompt-nickname")!.value = "Standup";
 field("save-prompt-text")!.value = "Post the daily standup";
 overlayCSS = true;
 resized(sidebar().parentElement as unknown as FakeElement);
 expect(!!bodyNode().inert).toBe(true);
 expect([field("save-prompt-nickname")?.value, field("save-prompt-text")?.value]).toEqual(["Standup", "Post the daily standup"]);
 overlayCSS = false;
 resized(sidebar().parentElement as unknown as FakeElement);
 form()?.all().find(n => n.tagName === "button" && n.textContent === "Cancel")?.click();
 await settle();
 await sidebarIs(false);
});

test("choosing the Inbox on a phone puts the list away like a topic does", async () => {
 // From the Inbox itself (nothing to switch to) and from a topic.
 await openPage("topics", topicPage());
 overlayCSS = true;
 await sidebarIs(true);
 inboxRow().click();
 await settle();
 expect([sidebar().dataset.open, bodyNode().dataset.sidebar, page.shownChat()?.paneID]).toEqual(["false", "closed", "p1"]);
 await sidebarIs(true);
 await openRow(TOPIC.title);
 expect(sidebar().dataset.open).toBe("false");
 await sidebarIs(true);
 inboxRow().click();
 await settle();
 expect([sidebar().dataset.open, topicsContent().hidden, page.shownChat()?.paneID]).toEqual(["false", true, "p1"]);
});

test("a slow suggestion Start that lands after a newer selection does not navigate; the list still gets the topic", async () => {
 const open = { kind: "topic_suggestion", id: "sg1", state: "open", title: "Later", reason: "", message_ids: [], ts_ms: Date.now() - 500 };
 const arrive = (token: string) => emit("topics:changed", { token, topics: [
  { topic_id: "t1", title: TOPIC.title, state: "idle", turns: 1, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 },
  { topic_id: "t9", title: "Later", state: "idle", turns: 1, queued: 0, created_unix_ms: 2, last_activity_unix_ms: 2 }],
  offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 1000 });
 const start = async () => {
  await openPage("chat", topicPage(), () => topicPage({ entries: [open] }));
  let landed!: (topicID: string) => void;
  answers["Desk.TopicsAcceptSuggestion"] = () => new Promise<string>(resolve => { landed = resolve; });
  const card = doc.body.all().find(n => n.className.includes("chat-suggestion-card"))!;
  card.all().find(n => n.tagName === "button" && n.text() === "Start")!.click();
  await settle();
  return { landed, token: String(calls.filter(c => c.method === "Desk.OpenAgentView").at(-1)!.args[1]) };
 };
 const rows = () => doc.body.all().filter(n => n.tagName === "button" && n.className.includes("topic-row")).map(n => n.text());
 // A draft chosen while Start was out.
 let started = await start();
 await sidebarIs(true);
 labelled("New topic").click(); await settle();
 started.landed("t9"); arrive(started.token); await settle();
 expect(topicsContent().all().some(n => n.className === "topic-chat")).toBe(false);
 expect(topicsContent().all().some(n => n.className.includes("topic-draft"))).toBe(true);
 expect(rows().some(text => text.includes("Later"))).toBe(true);
 // The Inbox chosen again while Start was out.
 page.closeInteraction();
 started = await start();
 await sidebarIs(true);
 inboxRow().click(); await settle();
 started.landed("t9"); arrive(started.token); await settle();
 expect([topicsContent().hidden, inboxRow().getAttribute("aria-current")]).toEqual([true, "true"]);
 expect(rows().some(text => text.includes("Later"))).toBe(true);
 // Left alone, the same Start opens its topic.
 page.closeInteraction();
 started = await start();
 started.landed("t9"); arrive(started.token); await settle();
 expect(topicsContent().all().some(n => n.className === "topic-chat" && n.text().includes("Later"))).toBe(true);
});

test("a Continued-in-topic link is plain text once Topics is withdrawn, and a click already on its way opens nothing", async () => {
 const accepted = { kind: "topic_suggestion", id: "sg9", state: "accepted", title: "Later", reason: "", message_ids: [], topic_id: "t9", ts_ms: Date.now() - 500 };
 await openPage("chat", topicPage(), () => topicPage({ entries: [accepted] }));
 const continued = () => doc.body.all().filter(n => n.className === "chat-suggestion-continued");
 const link = continued()[0]!;
 expect([continued().length, link.tagName]).toEqual([1, "a"]);
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 emit("topics:changed", { token, topics: [], offered: false, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 1000 });
 await settle();
 expect(continued().map(n => [n.tagName, n.getAttribute("href")])).toEqual([["span", null]]);
 link.click();
 await settle();
 expect([sidebar().dataset.open, topicsContent().hidden, bodyNode().dataset.topic, page.shownChat()?.paneID]).toEqual(["false", true, undefined, "p1"]);
});

test("discarding a draft on a phone, where the list is away, leaves the focus on the toolbar's Topics button; with the list showing, on New topic", async () => {
 await openPage("topics", topicPage());
 overlayCSS = true;
 await sidebarIs(true);
 await newTopic();
 expect([sidebar().dataset.open, !!draftPane()]).toEqual(["false", true]);
 draftPane()!.dispatchEvent(key("Escape"));
 await settle();
 expect([draftPane(), doc.activeElement === topicsToggle()]).toEqual([undefined, true]);
 // Wide, the list is beside the draft: back to New topic.
 overlayCSS = false;
 await sidebarIs(true);
 await newTopic();
 draftPane()!.dispatchEvent(key("Escape"));
 await settle();
 expect(doc.activeElement).toBe(labelled("New topic"));
});

test("start_failed and starting-topic disappearance while the list is open on a phone clear to Inbox without closing the list", async () => {
 await openPage("topics", topicPage());
 overlayCSS = true;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 const starting = { topic_id: "t-start", title: "Starting topic", state: "starting", turns: 0, queued: 0, created_unix_ms: 1, last_activity_unix_ms: 1 };
 emit("topics:changed", { token, topics: [starting], offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 100 });
 await settle();
 await sidebarIs(true);
 await openRow("Starting topic");
 expect([sidebar().dataset.open, topicsContent().hidden]).toEqual(["false", false]);
 // Reopen Topics list, then receive start_failed for the starting topic.
 topicsContent().all().find(n => n.className.includes("topic-list-open"))!.click();
 await settle();
 expect(sidebar().dataset.open).toBe("true");
 emit("topics:changed", { token, topics: [], offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 200, startFailed: { topicID: "t-start", problem: "Failed to start" } });
 await settle();
 expect([sidebar().dataset.open, bodyNode().dataset.sidebar, topicsContent().hidden, bodyNode().dataset.topic, inboxRow().getAttribute("aria-current")]).toEqual(["true", "open", true, undefined, "true"]);
 // Same when a 0-turn starting topic disappears from a fresh list without startFailed.
 emit("topics:changed", { token, topics: [starting], offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 300 });
 await settle();
 await openRow("Starting topic");
 await sidebarIs(true);
 emit("topics:changed", { token, topics: [], offered: true, loaded: true, suggestions: [], suggestionsServed: false, requestedMs: Date.now() + 400 });
 await settle();
 expect([sidebar().dataset.open, bodyNode().dataset.sidebar, topicsContent().hidden, inboxRow().getAttribute("aria-current")]).toEqual(["true", "open", true, "true"]);
});

test("a delayed draft Start after reopening Topics on a phone keeps the list open and replaces the draft row without navigating", async () => {
 const run = async (reopen: () => void, topicID: string) => {
  page.closeInteraction();
  await openPage("topics", topicPage());
  overlayCSS = true;
  await sidebarIs(true);
  await newTopic();
  expect([sidebar().dataset.open, !!draftPane()]).toEqual(["false", true]);
  type(inDraft("topic-draft-title"), "Delayed draft");
  type(inDraft("topic-draft-input"), "First message");
  let resolveStart!: (id: string) => void;
  answers["Desk.TopicsNew"] = () => new Promise<string>(resolve => { resolveStart = resolve; });
  inDraft("topic-draft-start").click();
  await settle();
  reopen();
  await settle();
  expect(sidebar().dataset.open).toBe("true");
  resolveStart(topicID);
  await settle();
  expect([sidebar().dataset.open, bodyNode().dataset.sidebar, topicsContent().hidden, draftPane(), draftRow()]).toEqual(["true", "open", true, undefined, undefined]);
  expect(doc.body.all().some(n => n.tagName === "button" && n.dataset.topic === topicID)).toBe(true);
  expect(inboxRow().getAttribute("aria-current")).toBe("true");
 };
 // Via the draft's own Topics button.
 await run(() => inDraft("topic-list-open").click(), "t-draft-btn");
 // Via the toolbar Topics button.
 await run(() => topicsToggle().click(), "t-toolbar-btn");
});

test("choosing Inbox on a phone moves focus to the visible Inbox composer or the toolbar Topics button", async () => {
 await openPage("topics", topicPage());
 overlayCSS = true;
 await sidebarIs(true);
 inboxRow().focus();
 inboxRow().click();
 await settle();
 const composer = doc.body.all().find(n => n.tagName === "textarea")!;
 expect([sidebar().dataset.open, doc.activeElement === composer]).toEqual(["false", true]);
 // When the composer cannot take focus (hidden, or a closed topic), focus falls back to the toolbar Topics button instead of BODY.
 await sidebarIs(true);
 composer.parentElement!.hidden = true;
 inboxRow().focus();
 inboxRow().click();
 await settle();
 expect([sidebar().dataset.open, doc.activeElement === topicsToggle()]).toEqual(["false", true]);
});

test("an owner's review row in a topic opens the review within that topic", async () => {
 const review = {
  run_id: "local-review-herdr-698-1", repo: "jerryfane/herdr", pull_request: 698, status: "approved", location: "local",
  requested_ms: Date.now() - 60_000, finished_ms: Date.now() - 1_000, has_transcript: true,
 };
 const { chat, token } = await openTopic(topicPage({ reviews: [review] }));
 answers["Desk.ReviewTranscript"] = (_token: unknown, run: unknown) =>
  JSON.stringify({ after: "r1", session_id: run, entries: [{ kind: "reply", id: "v1", ts_ms: 1000, text: "Approved at the head.", final: true }] });
 openStatus(chat);
 const card = withClass(chat, "chat-reviews")[0]!;
 withClass(card, "chat-subagents-finished")[0]!.click();
 const row = card.all().find(n => n.tagName === "button" && n.className === "chat-review-row");
 expect(row).toBeDefined();
 row!.click();
 await settle();
 const read = calls.find(c => c.method === "Desk.ReviewTranscript");
 expect(read?.args.slice(0, 3)).toEqual([token, "local-review-herdr-698-1", "t1"]);
 const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("review-sheet"))!;
 expect(sheet.text()).toContain("Approved at the head.");
 sheet.close();
});

test("an owner's CI check row in a topic renders and opens the CI detail sheet", async () => {
 const check = {
  id: "pr:jerryfane/herdr#748", kind: "pull_request", repo: "jerryfane/herdr", pull_request: 748,
  status: "running", passed: 5, failed: 0, running: 2, skipped: 0, total: 7,
  updated_ms: Date.now() - 30_000, url: "https://github.com/jerryfane/herdr/pull/748",
  jobs: [
   { name: "check (macos-latest)", status: "running", started_ms: Date.now() - 30_000, url: "https://github.com/jerryfane/herdr/actions/runs/1/job/1" },
  ],
 };
 const { chat } = await openTopic(topicPage({ ci_checks: [check] }));
 openStatus(chat);
 const card = withClass(chat, "chat-ci")[0]!;
 expect(card).toBeDefined();
 expect(card.text()).toContain("Checks 1 running");
 const row = card.all().find(n => n.tagName === "button" && n.className === "chat-ci-row");
 expect(row).toBeDefined();
 expect(row!.text()).toContain("PR #748 · herdr");
 row!.click();
 await settle();
 const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("ci-sheet"))!;
 expect(sheet).toBeDefined();
 expect(sheet.text()).toContain("CI checks · PR #748");
 expect(sheet.text()).toContain("check (macos-latest)");
 sheet.close();
});

test("ask_ui_not_found on an HTML form keeps Retry alongside Answer in Terminal in Chat and Question sheet", async () => {
 await openPage("chat", topicPage(), askPage({ session_id: "s-ask-ui-retry" }), { askForm: true });
 const retryGate = Promise.withResolvers<unknown>();
 let attempt = 0;
 answers["Desk.ChatAnswerForm"] = () => {
  attempt++;
  if (attempt === 1) return { code: "ask_ui_not_found", message: "No matching terminal question UI" };
  return retryGate.promise;
 };
 answerAsk("Ledger");
 const initialSubmit = withClass(inboxTranscript(), "ask-form-submit")[0]!;
 initialSubmit.focus();
 initialSubmit.click();
 await settle();

 // Chat card stays on Review with unchanged draft, error message, Retry, and Answer in Terminal.
 expect(reviewed()).toBe("Ledger");
 const chatProblem = withClass(inboxTranscript(), "chat-question-problem")[0];
 expect(chatProblem?.text()).toContain("isn't visible in the Terminal");
 expect(chatProblem?.getAttribute("role")).toBe("status");
 const chatActions = withClass(inboxTranscript(), "chat-question-actions")[0];
 expect(chatActions).toBeDefined();
 const chatRetry = withClass(chatActions!, "ask-form-submit")[0]!;
 expect(chatRetry.text()).toBe("Retry");
 expect(doc.activeElement).toBe(chatRetry);
 expect(withClass(chatActions!, "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);

 // Question modal/sheet mirrors the same state and lets the user Retry with the same draft.
 withClass(inboxTranscript(), "chat-question-open")[0]!.click();
 const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
 expect(sheet).toBeDefined();
 expect(withClass(sheet, "ask-form-review-answer")[0]?.text()).toBe("Ledger");
 expect(withClass(sheet, "chat-question-problem")[0]?.text()).toContain("isn't visible in the Terminal");
 const sheetRetry = withClass(sheet, "ask-form-submit")[0]!;
 expect(sheetRetry.text()).toBe("Retry");
 expect(withClass(sheet, "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);

 // Clicking Retry clears the stale error while sending and shows a disabled spinner button.
 sheetRetry.click();
 expect(withClass(sheet, "chat-question-problem")).toHaveLength(0);
 const busy = withClass(sheet, "ask-form-submit")[0]!;
 expect(busy.disabled).toBe(true);
 expect(busy.getAttribute("aria-busy")).toBe("true");
 expect(busy.querySelector(".spinner")).not.toBeNull();
 expect(busy.text()).toContain("Sending…");

 // On success, the exact draft answers were re-sent and both surfaces settle to answered.
 retryGate.resolve({ status: "answered", answers: [{ name: "name", question: "What should it be called?", answer: "Ledger" }] });
 await settle();
 expect(calls.filter(c => c.method === "Desk.ChatAnswerForm").map(c => c.args[2])).toEqual([
  { name: { text: "Ledger" } },
  { name: { text: "Ledger" } },
 ]);
 expect(withClass(inboxTranscript(), "chat-question-problem")).toHaveLength(0);
 expect(withClass(inboxTranscript(), "ask-form-submit")).toHaveLength(0);
 expect(withClass(inboxTranscript(), "chat-question-terminal")).toHaveLength(0);
 expect(withClass(inboxTranscript(), "ask-form-answered-text").map(n => n.text())).toEqual(["Ledger"]);
 expect(withClass(sheet, "ask-form-answered-text").map(n => n.text())).toEqual(["Ledger"]);
 sheet.close();
});

test("ask_unsupported on an HTML form offers only Answer in Terminal while selection_mismatch keeps Retry", async () => {
 await openPage("chat", topicPage(), askPage({ session_id: "s-ask-unsupported" }), { askForm: true });
 answers["Desk.ChatAnswerForm"] = () => ({ code: "selection_mismatch", message: "The displayed options changed" });
 answerAsk("Ledger");
 withClass(inboxTranscript(), "ask-form-submit")[0]!.click();
 await settle();
 expect(reviewed()).toBe("Ledger");
 expect(withClass(inboxTranscript(), "ask-form-submit").map(n => n.text())).toEqual(["Retry"]);
 expect(withClass(inboxTranscript(), "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);

 // Now herdr reports the form cannot be driven from chat at all (ask_unsupported): no Retry button.
 answers["Desk.ChatAnswerForm"] = () => ({ code: "ask_unsupported", message: "The form has controls herdr can't drive" });
 const retryBeforeUnsupported = withClass(inboxTranscript(), "ask-form-submit")[0]!;
 retryBeforeUnsupported.focus();
 retryBeforeUnsupported.click();
 await settle();
 expect(withClass(inboxTranscript(), "chat-question-problem")[0]?.text()).toBe("This form can't be answered from the chat.");
 expect(withClass(inboxTranscript(), "ask-form-submit")).toHaveLength(0);
 const terminalBtn = withClass(inboxTranscript(), "chat-question-terminal")[0]!;
 expect(terminalBtn.text()).toBe("Answer in Terminal");
 expect(doc.activeElement).toBe(terminalBtn);
});

test("legacy single-select ask keeps Retry alongside Answer in Terminal on transient errors and omits Retry on ask_unsupported", async () => {
 const legacyAsk = {
  id: "q-legacy",
  answerable: true,
  questions: [{ question: "Which verification should run?", multi: false, options: ["Run tests", "Inspect the diff"], recommended: 0 }],
 };
 const legacyPage = (session: string) => topicPage({ session_id: session, after: "a2", pending_ask: legacyAsk });

 // 1) ask_ui_not_found: options stay clickable, and Retry + Answer in Terminal both appear.
 await openPage("chat", topicPage(), legacyPage("s-legacy-ui"));
 let callsToAnswer = 0;
 answers["Desk.ChatAnswer"] = () => {
  callsToAnswer++;
  return callsToAnswer === 1 ? { code: "ask_ui_not_found", message: "No matching terminal question UI" } : { status: "answered" };
 };
 withClass(inboxTranscript(), "chat-question-option")[0]!.click();
 await settle();

 expect(withClass(inboxTranscript(), "chat-question-problem")[0]?.text()).toContain("isn't visible in the Terminal");
 expect(withClass(inboxTranscript(), "chat-question-option").every(n => n.tagName === "button" && !n.classList.contains("readonly"))).toBe(true);
 const actions = withClass(inboxTranscript(), "chat-question-actions")[0];
 expect(actions).toBeDefined();
 const retry = withClass(actions!, "chat-question-retry")[0]!;
 expect(retry.text()).toBe("Retry");
 expect(withClass(actions!, "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);

 // Clicking Retry resends the failed option ("Run tests") and settles to answered.
 retry.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.ChatAnswer").map(c => [c.args[1], c.args[2]])).toEqual([
  ["q-legacy", "Run tests"],
  ["q-legacy", "Run tests"],
 ]);
 expect(withClass(inboxTranscript(), "chat-question-answer")[0]?.text()).toContain("Run tests");
 expect(withClass(inboxTranscript(), "chat-question-retry")).toHaveLength(0);
 expect(withClass(inboxTranscript(), "chat-question-terminal")).toHaveLength(0);

 // 2) selection_mismatch: Retry + Answer in Terminal both appear and options stay clickable.
 page.closeInteraction();
 await openPage("chat", topicPage(), legacyPage("s-legacy-mismatch"));
 answers["Desk.ChatAnswer"] = () => ({ code: "selection_mismatch", message: "The displayed options changed" });
 withClass(inboxTranscript(), "chat-question-option")[1]!.click();
 await settle();
 expect(withClass(inboxTranscript(), "chat-question-retry").map(n => n.text())).toEqual(["Retry"]);
 expect(withClass(inboxTranscript(), "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);
 expect(withClass(inboxTranscript(), "chat-question-option").every(n => n.tagName === "button")).toBe(true);

 // 3) ask_unsupported: options become read-only and only Answer in Terminal is shown (no Retry).
 page.closeInteraction();
 await openPage("chat", topicPage(), legacyPage("s-legacy-unsupported"));
 answers["Desk.ChatAnswer"] = () => ({ code: "ask_unsupported", message: "unsupported" });
 withClass(inboxTranscript(), "chat-question-option")[0]!.click();
 await settle();
 expect(withClass(inboxTranscript(), "chat-question-problem")[0]?.text()).toBe("This question can't be answered from the chat.");
 expect(withClass(inboxTranscript(), "chat-question-option").every(n => n.tagName === "div" && n.classList.contains("readonly"))).toBe(true);
 expect(withClass(inboxTranscript(), "chat-question-retry")).toHaveLength(0);
 expect(withClass(inboxTranscript(), "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);
});

test("late ask_ui_not_found refusal preserves focus on review answer row instead of redirecting to Retry in Chat and Question sheet", async () => {
 for (const surface of ["chat", "sheet"] as const) {
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), askPage({ session_id: `s-p1-focus-${surface}` }), { askForm: true });
  const gate = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => gate.promise;
  answerAsk("Ledger");

  let root: FakeElement = inboxTranscript();
  let sheet: FakeElement | null = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   expect(sheet).toBeDefined();
   root = sheet;
  }

  // User submits via keyboard (focus starts on Submit), then Tabs to review row 0 while RPC is pending.
  const submit = withClass(root, "ask-form-submit")[0]!;
  submit.focus();
  submit.click();
  expect(withClass(root, "ask-form-submit")[0]!.disabled).toBe(true);

  const reviewRowBefore = withClass(root, "ask-form-review-row")[0]!;
  reviewRowBefore.focus();
  expect(doc.activeElement).toBe(reviewRowBefore);

  // Late refusal arrives and redraws the card.
  gate.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
  await settle();

  const reviewRowAfter = withClass(root, "ask-form-review-row")[0]!;
  const retry = withClass(root, "ask-form-submit")[0]!;
  expect(retry.text()).toBe("Retry");
  expect(doc.activeElement).toBe(reviewRowAfter);
  expect(doc.activeElement).not.toBe(retry);

  // Activating the focused element (as pressing Enter does) opens field 0 to edit — never resends the old draft.
  (doc.activeElement as FakeElement).click();
  await settle();
  expect(withClass(root, "ask-form-input")).toHaveLength(1);
  expect(calls.filter(c => c.method === "Desk.ChatAnswerForm")).toHaveLength(1);

  sheet?.close();
 }
});

test("HTML form refusal moves focus from Submit to Retry on ask_ui_not_found and to Answer in Terminal on ask_unsupported in Chat and Question sheet", async () => {
 for (const surface of ["chat", "sheet"] as const) {
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), askPage({ session_id: `s-pos-focus-${surface}` }), { askForm: true });
  let attempt = 0;
  answers["Desk.ChatAnswerForm"] = () => {
   attempt++;
   return attempt === 1
    ? { code: "ask_ui_not_found", message: "No matching terminal question UI" }
    : { code: "ask_unsupported", message: "The form has controls herdr can't drive" };
  };
  answerAsk("Ledger");

  let root: FakeElement = inboxTranscript();
  let sheet: FakeElement | null = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   root = sheet;
  }

  // Focus stays on Submit -> ask_ui_not_found moves focus to Retry.
  const submit = withClass(root, "ask-form-submit")[0]!;
  submit.focus();
  submit.click();
  await settle();
  const retry = withClass(root, "ask-form-submit")[0]!;
  expect(retry.text()).toBe("Retry");
  expect(doc.activeElement).toBe(retry);

  // Focus stays on Retry -> ask_unsupported moves focus to Answer in Terminal.
  retry.focus();
  retry.click();
  await settle();
  const terminalBtn = withClass(root, "chat-question-terminal")[0]!;
  expect(terminalBtn.text()).toBe("Answer in Terminal");
  expect(doc.activeElement).toBe(terminalBtn);

  sheet?.close();
 }
});

test("legacy single-select ask refusal moves focus to Retry or Answer in Terminal, preserves deliberate focus away, and keeps Retry busy and uniquely primary", async () => {
 const legacyAsk = {
  id: "q-legacy-focus",
  answerable: true,
  questions: [{ question: "Which verification should run?", multi: false, options: ["Run tests", "Inspect the diff"], recommended: 0 }],
 };
 for (const surface of ["chat", "sheet"] as const) {
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), topicPage({ session_id: `s-legacy-focus-${surface}`, after: "a2", pending_ask: legacyAsk }));

  let root: FakeElement = inboxTranscript();
  let sheet: FakeElement | null = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   root = sheet;
  }

  // 1) Initial submit on option 0 -> ask_ui_not_found moves focus to Retry (never body) and makes Retry the single primary.
  const firstGate = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswer"] = () => firstGate.promise;
  const opt0 = withClass(root, "chat-question-option")[0]!;
  expect(opt0.classList.contains("primary")).toBe(true);
  opt0.focus();
  opt0.click();
  firstGate.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
  await settle();

  const retry1 = withClass(root, "chat-question-retry")[0]!;
  expect(retry1.text()).toBe("Retry");
  expect(doc.activeElement).toBe(retry1);
  expect(withClass(root, "chat-question-option").some(n => n.classList.contains("primary"))).toBe(false);

  // 2) Clicking Retry shows busy spinner button while resending; deliberate Tab away preserves focus on refusal.
  const retryGate = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswer"] = () => retryGate.promise;
  retry1.focus();
  retry1.click();
  expect(withClass(root, "chat-question-problem")).toHaveLength(0);
  const busyRetry = withClass(root, "chat-question-retry")[0]!;
  expect(busyRetry.disabled).toBe(true);
  expect(busyRetry.getAttribute("aria-busy")).toBe("true");
  expect(busyRetry.querySelector(".spinner")).not.toBeNull();
  expect(busyRetry.text()).toContain("Sending…");

  // User Tabs to Answer in Terminal while Retry is in flight -> refusal preserves focus on Answer in Terminal!
  const terminalDuringSend = withClass(root, "chat-question-terminal")[0]!;
  terminalDuringSend.focus();
  expect(doc.activeElement).toBe(terminalDuringSend);
  retryGate.resolve({ code: "ask_ui_not_found", message: "Still hidden" });
  await settle();

  const terminalAfter = withClass(root, "chat-question-terminal")[0]!;
  const retry2 = withClass(root, "chat-question-retry")[0]!;
  expect(doc.activeElement).toBe(terminalAfter);
  expect(doc.activeElement).not.toBe(retry2);

  // 3) User Tabs outside the card while Retry is in flight (Open question in Chat / Done in sheet) -> preserved on refusal.
  const outsideGate = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswer"] = () => outsideGate.promise;
  retry2.focus();
  retry2.click();
  const outsideControl = surface === "sheet"
   ? sheet!.querySelector("header")!.querySelector("button")!
   : withClass(root, "chat-question-open")[0]!;
  outsideControl.focus();
  expect(doc.activeElement).toBe(outsideControl);
  outsideGate.resolve({ code: "ask_ui_not_found", message: "Still hidden" });
  await settle();
  const expectedOutside = surface === "sheet"
   ? outsideControl
   : withClass(root, "chat-question-open")[0]!;
  expect(doc.activeElement).toBe(expectedOutside);

  // 4) Submitting Retry without moving focus -> ask_unsupported moves focus to Answer in Terminal.
  answers["Desk.ChatAnswer"] = () => ({ code: "ask_unsupported", message: "unsupported" });
  const retry3 = withClass(root, "chat-question-retry")[0]!;
  retry3.focus();
  retry3.click();
  await settle();
  expect(withClass(root, "chat-question-retry")).toHaveLength(0);
  const terminalOnly = withClass(root, "chat-question-terminal")[0]!;
  expect(doc.activeElement).toBe(terminalOnly);

  sheet?.close();
 }
});

test("legacy ask refusal does not steal focus to Retry after clicking non-focusable title in Chat and Question sheet", async () => {
 const legacyAsk = {
  id: "q-legacy-title-click",
  answerable: true,
  questions: [{ question: "Which verification should run?", multi: false, options: ["Run tests", "Inspect the diff"], recommended: 0 }],
 };
 for (const surface of ["chat", "sheet"] as const) {
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), topicPage({ session_id: `s-legacy-title-${surface}`, after: "a2", pending_ask: legacyAsk }));

  let root: FakeElement = inboxTranscript();
  let sheet: FakeElement | null = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   expect(sheet).toBeDefined();
   root = sheet;
  }

  const win = doc.defaultView;
  const basePointer = win.count("pointerdown");
  const baseKey = win.count("keydown");
  const baseFocusIn = win.count("focusin");

  // Submit legacy option while focused, then move focus to Open question / Done and click the
  // non-focusable question title while the RPC is in flight (browser sets activeElement to BODY/DIALOG).
  const gate = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswer"] = () => gate.promise;
  const opt0 = withClass(root, "chat-question-option")[0]!;
  opt0.focus();
  opt0.click();

  const away = surface === "sheet"
   ? sheet!.querySelector("header")!.querySelector("button")!
   : withClass(root, "chat-question-open")[0]!;
  away.focus();
  expect(doc.activeElement).toBe(away);

  const title = withClass(root, "chat-question-title")[0]!;
  title.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  const expectedBlurTarget = surface === "sheet" ? sheet! : doc.body;
  doc.activeElement = expectedBlurTarget;

  // Disarming must detach all window capture recovery listeners immediately.
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);

  // Late ask_ui_not_found refusal settles: focus must stay on BODY/DIALOG, NOT jump to Retry.
  gate.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
  await settle();

  const retry = withClass(root, "chat-question-retry")[0]!;
  expect(retry.text()).toBe("Retry");
  expect(doc.activeElement).toBe(expectedBlurTarget);
  expect(doc.activeElement).not.toBe(retry);

  // Pressing Enter on the current activeElement must NOT resubmit the old option.
  doc.activeElement!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
  if (doc.activeElement === retry) retry.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatAnswer")).toHaveLength(1);

  sheet?.close();
 }
});

test("HTML form refusal does not steal focus to Retry after clicking non-focusable title or intervening activity in Chat and Question sheet", async () => {
 for (const surface of ["chat", "sheet"] as const) {
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), askPage({ session_id: `s-form-title-${surface}` }), { askForm: true });
  answerAsk("Ledger");

  let root: FakeElement = inboxTranscript();
  let sheet: FakeElement | null = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   expect(sheet).toBeDefined();
   root = sheet;
  }

  const win = doc.defaultView;
  const basePointer = win.count("pointerdown");
  const baseKey = win.count("keydown");
  const baseFocusIn = win.count("focusin");
  const expectedBlurTarget = surface === "sheet" ? sheet! : doc.body;

  // 1) Title pointerdown while RPC is pending -> activeElement becomes BODY/DIALOG -> must NOT steal focus to Retry.
  const gate1 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => gate1.promise;
  const submit = withClass(root, "ask-form-submit")[0]!;
  submit.focus();
  submit.click();

  const title = withClass(root, "ask-form-title")[0]!;
  title.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  doc.activeElement = expectedBlurTarget;
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);

  gate1.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
  await settle();

  const retry1 = withClass(root, "ask-form-submit")[0]!;
  expect(retry1.text()).toBe("Retry");
  expect(doc.activeElement).toBe(expectedBlurTarget);
  expect(doc.activeElement).not.toBe(retry1);
  doc.activeElement!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
  if (doc.activeElement === retry1) retry1.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.ChatAnswerForm")).toHaveLength(1);

  // 2) Keydown while RPC is pending disarms even if activeElement ends up on BODY/DIALOG.
  const gate2 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => gate2.promise;
  retry1.focus();
  retry1.click();
  doc.body.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true }), { key: "Tab" }));
  doc.activeElement = expectedBlurTarget;
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);
  gate2.resolve({ code: "ask_ui_not_found", message: "Still hidden" });
  await settle();
  const retry2 = withClass(root, "ask-form-submit")[0]!;
  expect(doc.activeElement).toBe(expectedBlurTarget);
  expect(doc.activeElement).not.toBe(retry2);

  // 3) Non-programmatic focusin onto another element disarms even if focus later falls back to BODY/DIALOG.
  const gate3 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => gate3.promise;
  retry2.focus();
  retry2.click();
  const backBtn = withClass(root, "ask-form-link")[0]!;
  backBtn.dispatchEvent(new Event("focusin", { bubbles: true }));
  doc.activeElement = expectedBlurTarget;
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);
  gate3.resolve({ code: "ask_ui_not_found", message: "Still hidden" });
  await settle();
  const retry3 = withClass(root, "ask-form-submit")[0]!;
  expect(doc.activeElement).toBe(expectedBlurTarget);
  expect(doc.activeElement).not.toBe(retry3);

  // 4) Clicking Submit/Retry when activeElement is NOT the trigger never arms recovery.
  const gate4 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => gate4.promise;
  doc.activeElement = expectedBlurTarget;
  retry3.click();
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);
  gate4.resolve({ code: "ask_ui_not_found", message: "Still hidden" });
  await settle();
  expect(doc.activeElement).toBe(expectedBlurTarget);

  sheet?.close();
 }
});

test("armed ask refusal recovers focus to Retry and Answer in Terminal with zero intervening activity in Chat and Question sheet", async () => {
 const legacyAsk = {
  id: "q-armed-legacy",
  answerable: true,
  questions: [{ question: "Which verification should run?", multi: false, options: ["Run tests", "Inspect the diff"], recommended: 0 }],
 };
 for (const surface of ["chat", "sheet"] as const) {
  // Legacy ask: armed submit -> ask_ui_not_found -> Retry; armed Retry -> ask_unsupported -> Answer in Terminal.
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), topicPage({ session_id: `s-armed-legacy-${surface}`, after: "a2", pending_ask: legacyAsk }));
  let root: FakeElement = inboxTranscript();
  let sheet: FakeElement | null = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   root = sheet;
  }
  const win = doc.defaultView;
  const basePointer = win.count("pointerdown");
  const baseKey = win.count("keydown");
  const baseFocusIn = win.count("focusin");

  const gate1 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswer"] = () => gate1.promise;
  const opt0 = withClass(root, "chat-question-option")[0]!;
  opt0.focus();
  opt0.click();
  gate1.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
  await settle();
  const retry = withClass(root, "chat-question-retry")[0]!;
  expect(doc.activeElement).toBe(retry);
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);

  const gate2 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswer"] = () => gate2.promise;
  retry.focus();
  retry.click();
  gate2.resolve({ code: "ask_unsupported", message: "unsupported" });
  await settle();
  const terminal = withClass(root, "chat-question-terminal")[0]!;
  expect(doc.activeElement).toBe(terminal);
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);
  sheet?.close();

  // HTML form: armed submit -> ask_ui_not_found -> Retry; armed Retry -> ask_unsupported -> Answer in Terminal;
  // also verify listener cleanup on closeInteraction while armed.
  page.closeInteraction();
  calls = [];
  await openPage("chat", topicPage(), askPage({ session_id: `s-armed-form-${surface}` }), { askForm: true });
  answerAsk("Ledger");
  root = inboxTranscript();
  sheet = null;
  if (surface === "sheet") {
   withClass(inboxTranscript(), "chat-question-open")[0]!.click();
   sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
   root = sheet;
  }

  const formGate1 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => formGate1.promise;
  const submit = withClass(root, "ask-form-submit")[0]!;
  submit.focus();
  submit.click();
  formGate1.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
  await settle();
  const formRetry = withClass(root, "ask-form-submit")[0]!;
  expect(formRetry.text()).toBe("Retry");
  expect(doc.activeElement).toBe(formRetry);
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);

  const formGate2 = Promise.withResolvers<unknown>();
  answers["Desk.ChatAnswerForm"] = () => formGate2.promise;
  formRetry.focus();
  formRetry.click();
  formGate2.resolve({ code: "ask_unsupported", message: "unsupported" });
  await settle();
  const formTerminal = withClass(root, "chat-question-terminal")[0]!;
  expect(doc.activeElement).toBe(formTerminal);
  expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual([basePointer, baseKey, baseFocusIn]);
  sheet?.close();
 }

 // Destroying/switching away while armed detaches all recovery listeners cleanly.
 page.closeInteraction();
 calls = [];
 await openPage("chat", topicPage(), askPage({ session_id: "s-armed-destroy" }), { askForm: true });
 answerAsk("Ledger");
 const win = doc.defaultView;
 const destroyBase = [win.count("pointerdown"), win.count("keydown"), win.count("focusin")];
 answers["Desk.ChatAnswerForm"] = () => new Promise(() => {});
 const destroySubmit = withClass(inboxTranscript(), "ask-form-submit")[0]!;
 destroySubmit.focus();
 destroySubmit.click();
 expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual(destroyBase.map(n => n + 1));
 page.closeInteraction();
 expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual(destroyBase);
});

test("Escape closing Find while ask submit is in flight disarms recovery so late ask_ui_not_found does not focus Retry", async () => {
 const win = doc.defaultView;
 // 1) HTML form ask
 page.closeInteraction();
 calls = [];
 await openPage("chat", topicPage(), askPage({ session_id: "s-find-esc-form" }), { askForm: true });
 answerAsk("Ledger");
 const findBar1 = doc.body.all().find(n => n.classList.contains("pane-find"))!;
 expect(page.openInteractionFind()).toBe(true);
 expect(findBar1.hidden).toBe(false);

 const base1 = [win.count("pointerdown"), win.count("keydown"), win.count("focusin")];
 const formGate = Promise.withResolvers<unknown>();
 answers["Desk.ChatAnswerForm"] = () => formGate.promise;
 const submit = withClass(inboxTranscript(), "ask-form-submit")[0]!;
 submit.focus();
 submit.click();

 // The send redrew the form, taking the focused Submit out of the page: a browser's focus falls
 // to the body, where the Escape below is pressed.
 doc.activeElement = doc.body;
 // Pressing Escape closes Find via interaction.ts's window capture listener (which calls stopPropagation()).
 doc.body.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
 expect(findBar1.hidden).toBe(true);

 formGate.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
 await settle();

 const formRetry = withClass(inboxTranscript(), "ask-form-submit")[0]!;
 expect(formRetry.text()).toBe("Retry");
 expect(doc.activeElement).toBe(doc.body);
 expect(doc.activeElement).not.toBe(formRetry);
 doc.activeElement!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
 if (doc.activeElement === formRetry) formRetry.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.ChatAnswerForm")).toHaveLength(1);
 expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual(base1);

 // 2) Legacy ask
 const legacyAsk = {
  id: "q-find-esc-legacy",
  answerable: true,
  questions: [{ question: "Which verification should run?", multi: false, options: ["Run tests", "Inspect the diff"], recommended: 0 }],
 };
 page.closeInteraction();
 calls = [];
 await openPage("chat", topicPage(), topicPage({ session_id: "s-find-esc-legacy", after: "a2", pending_ask: legacyAsk }));
 const findBar2 = doc.body.all().find(n => n.classList.contains("pane-find"))!;
 expect(page.openInteractionFind()).toBe(true);
 expect(findBar2.hidden).toBe(false);

 const base2 = [win.count("pointerdown"), win.count("keydown"), win.count("focusin")];
 const legacyGate = Promise.withResolvers<unknown>();
 answers["Desk.ChatAnswer"] = () => legacyGate.promise;
 const opt0 = withClass(inboxTranscript(), "chat-question-option")[0]!;
 opt0.focus();
 opt0.click();

 // As above: the answered question was redrawn, so the focus is on the body.
 doc.activeElement = doc.body;
 doc.body.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
 expect(findBar2.hidden).toBe(true);

 legacyGate.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
 await settle();

 const legacyRetry = withClass(inboxTranscript(), "chat-question-retry")[0]!;
 expect(legacyRetry.text()).toBe("Retry");
 expect(doc.activeElement).toBe(doc.body);
 expect(doc.activeElement).not.toBe(legacyRetry);
 doc.activeElement!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }));
 if (doc.activeElement === legacyRetry) legacyRetry.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.ChatAnswer")).toHaveLength(1);
 expect([win.count("pointerdown"), win.count("keydown"), win.count("focusin")]).toEqual(base2);
});

test("Question sheet keeps unchanged Show context subtree and focused Markdown link mounted across refusal redraw", async () => {
 page.closeInteraction();
 calls = [];
 await openPage("chat", topicPage(), askPage({
  session_id: "s-p2-context-link",
  entries: [
   { kind: "user", id: "u-ctx", ts_ms: 1, text: "Review [the spec](https://example.com/spec) before answering." },
  ],
 }), { askForm: true });
 answerAsk("Ledger");

 withClass(inboxTranscript(), "chat-question-open")[0]!.click();
 const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("chat-question-sheet"))!;
 expect(sheet).toBeDefined();

 const detailsBefore = sheet.querySelector("details")!;
 expect(detailsBefore).not.toBeNull();
 detailsBefore.open = true;
 const linkBefore = detailsBefore.querySelector("a")!;
 expect(linkBefore).not.toBeNull();
 expect(linkBefore.text()).toBe("the spec");
 expect(detailsBefore.inserted).toBe(1);

 const gate = Promise.withResolvers<unknown>();
 answers["Desk.ChatAnswerForm"] = () => gate.promise;
 const submit = withClass(sheet, "ask-form-submit")[0]!;
 submit.focus();
 submit.click();

 // Context subtree stays mounted while sending; user focuses the Markdown link inside Show context.
 expect(sheet.querySelector("details")).toBe(detailsBefore);
 expect(detailsBefore.open).toBe(true);
 expect(linkBefore.isConnected).toBe(true);
 linkBefore.dispatchEvent(new Event("pointerdown", { bubbles: true }));
 linkBefore.focus();
 expect(doc.activeElement).toBe(linkBefore);

 // Late ask_ui_not_found refusal redraws the sheet's question card.
 gate.resolve({ code: "ask_ui_not_found", message: "No matching terminal question UI" });
 await settle();

 const retry = withClass(sheet, "ask-form-submit")[0]!;
 expect(retry.text()).toBe("Retry");
 expect(sheet.querySelector("details")).toBe(detailsBefore);
 expect(detailsBefore.open).toBe(true);
 expect(detailsBefore.inserted).toBe(1);
 expect(linkBefore.isConnected).toBe(true);
 expect(sheet.querySelector("a")).toBe(linkBefore);
 expect(doc.activeElement).toBe(linkBefore);

 sheet.close();
});

test("background prompt-send verification keeps neutral state until settled, surfaces failures, handles early/matched outcomes, and preserves rollover receipt (#1292 #1293 #1294)", async () => {
 await withHeldPoll(async poll => {
  let sessionID = "s1";
  let entries: Record<string, unknown>[] = [];
  await openChatMode(() => topicPage({ session_id: sessionID, entries }));
  const token = calls.findLast(c => c.method === "Desk.OpenAgentView")!.args[1] as string;
  const send = (text: string) => {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = text;
   input.dispatchEvent(new Event("input"));
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  };
  const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
  const receipts = () => doc.body.all().filter(n => n.className === "chat-send-receipt").map(n => n.text());
  const pressBtn = () => status().all().find(n => n.className === "interaction-status-action");

  // 1. Verifying receipt shows neutral "Confirmation pending" (never "Accepted by agent" before
  //    verification completes, #1292), then prompt-send:settled(submitted) upgrades it.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-1" });
  send("verify submitted");
  await settle();
  expect(receipts()).toEqual(["Confirmation pending"]);
  expect(status().text()).toBe("");

  emit("prompt-send:settled", { token, verifyID: "pv-1", delivery: "submitted" });
  await settle();
  expect(receipts()).toEqual(["Accepted by agent"]);
  expect(status().text()).toBe("");

  // Match the first prompt so the outbox clears cleanly before the next case.
  entries = [{ id: "u1", kind: "user", text: "verify submitted", ts_ms: Date.now() }];
  await poll();
  expect(receipts()).toEqual([]);

  // 2. Background needsEnter surfaces "Waiting for Enter in terminal" + Press Enter button.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-2" });
  send("stuck prompt");
  await settle();
  expect(receipts()).toEqual(["Confirmation pending"]);
  emit("prompt-send:settled", { token, verifyID: "pv-2", delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  await settle();
  expect(receipts()).toEqual(["Confirmation pending"]);
  expect(status().text()).toContain("Waiting for Enter in terminal");
  expect(pressBtn()).toBeDefined();

  // Matching the prompt in transcript clears the notice and outbox.
  entries = [...entries, { id: "u2", kind: "user", text: "stuck prompt", ts_ms: Date.now() }];
  await poll();
  expect(receipts()).toEqual([]);
  expect(status().text()).toBe("");

  // 3. Background unverified written_to_pty surfaces the unverified note.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-3" });
  send("unverified prompt");
  await settle();
  emit("prompt-send:settled", { token, verifyID: "pv-3", delivery: "written_to_pty", note: "Sent to terminal; agent submission not verified" });
  await settle();
  expect(status().text()).toBe("Sent to terminal; agent submission not verified");
  expect(pressBtn()).toBeUndefined();
  entries = [...entries, { id: "u3", kind: "user", text: "unverified prompt", ts_ms: Date.now() }];
  await poll();

  // 4. Early prompt-send:settled arriving BEFORE Desk.ChatPrompt resolves is buffered and applied,
  //    AND clears an earlier send's error text from the footer (#1308).
  answers["Desk.ChatPrompt"] = () => Promise.reject(new Error("earlier send refused"));
  send("fails first");
  await settle();
  expect(status().text()).toBe("earlier send refused");

  let resolveEarly!: (v: string) => void;
  answers["Desk.ChatPrompt"] = () => new Promise<string>(r => { resolveEarly = r; });
  send("early settle");
  await settle();
  emit("prompt-send:settled", { token, verifyID: "pv-4", delivery: "submitted" });
  resolveEarly(JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-4" }));
  await settle();
  expect(receipts()).toEqual(["Accepted by agent"]);
  expect(status().text()).toBe("");
  entries = [...entries, { id: "u4", kind: "user", text: "early settle", ts_ms: Date.now() }];
  await poll();

  // 5. Already-matched prompt ignores a late failure outcome (never resurrects a stale warning).
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-5" });
  send("matched before late fail");
  await settle();
  entries = [...entries, { id: "u5", kind: "user", text: "matched before late fail", ts_ms: Date.now() }];
  await poll();
  emit("prompt-send:settled", { token, verifyID: "pv-5", delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  await settle();
  expect(status().text()).toBe("");
  expect(pressBtn()).toBeUndefined();

  // 6. Session rollover while verifying drops the bubble (detached); subsequent submitted outcome
  //    MUST show "Accepted by agent" in the footer instead of silence (#1293).
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-6" });
  send("rollover while verifying");
  await settle();
  expect(receipts()).toEqual(["Confirmation pending"]);
  sessionID = "s2";
  entries = [];
  await poll();
  expect(receipts()).toEqual([]);
  emit("prompt-send:settled", { token, verifyID: "pv-6", delivery: "submitted" });
  await settle();
  expect(status().text()).toBe("Accepted by agent");
  expect(pressBtn()).toBeUndefined();

  // 7. A late submitted outcome for an earlier detached send MUST NOT overwrite a newer send's
  //    refusal in the footer (#1307).
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-7" });
  send("detached before newer refusal");
  await settle();
  sessionID = "s3";
  entries = [];
  await poll();
  answers["Desk.ChatPrompt"] = () => Promise.reject(new Error("newer prompt refused"));
  send("newer refused prompt");
  await settle();
  expect(status().text()).toBe("newer prompt refused");
  emit("prompt-send:settled", { token, verifyID: "pv-7", delivery: "submitted" });
  await settle();
  expect(status().text()).toBe("newer prompt refused");

  // 8. Neither may a late unconfirmed or needs-Enter outcome of an earlier send (#1389).
  for (const [verifyID, needsEnter] of [["pv-8", false], ["pv-9", true]] as const) {
   answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID });
   send(`first prompt ${verifyID}`);
   await settle();
   answers["Desk.ChatPrompt"] = () => Promise.reject(new Error("second prompt refused"));
   send(`second prompt ${verifyID}`);
   await settle();
   expect(status().text()).toBe("second prompt refused");
   emit("prompt-send:settled", { token, verifyID, delivery: "written_to_pty", needsEnter, note: "Sent to terminal; agent submission not verified" });
   await settle();
   expect(status().text()).toBe("second prompt refused");
  }

  // 9. The latest send's own outcome replaces a footer text that isn't about a send (#1416).
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-10" });
  send("latest prompt");
  await settle();
  answers["Desk.ReadAgentText"] = () => Promise.reject(new Error("screen not readable"));
  emit("paneActionChosen", { paneID: "p1", action: "copy-screen", sheet: null });
  await settle();
  expect(status().text()).toBe("screen not readable");
  emit("prompt-send:settled", { token, verifyID: "pv-10", delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
  await settle();
  expect(status().text()).toContain("Waiting for Enter in terminal");
  expect(pressBtn()).toBeDefined();

  // 10. A message the draft store refused is the newer one: the send before it leaves its reason (#1441).
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-11" });
  send("sent before the store failed");
  await settle();
  const store = G.localStorage as { setItem: (k: string, v: string) => void }, setItem = store.setItem;
  try {
   const input = doc.body.all().find(n => n.tagName === "textarea")!;
   input.value = "never sent"; input.dispatchEvent(new Event("input"));
   store.setItem = () => { throw new Error("quota"); };
   input.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
   await settle();
  } finally { store.setItem = setItem; }
  expect(status().text()).toBe("Couldn't save the draft; not sent.");
  emit("prompt-send:settled", { token, verifyID: "pv-11", delivery: "unconfirmed", note: "Sent to terminal; agent submission not verified" });
  await settle();
  expect(status().text()).toBe("Couldn't save the draft; not sent.");
  // The next message that goes out takes the reason away.
  answers["Desk.ChatPrompt"] = () => JSON.stringify({ delivery: "submitted" });
  send("goes out");
  await settle();
  expect(status().text()).toBe("");
 });
});

// The sign-in of an omp agent (signIn.ts, herdr#1320), on the page that holds it.
describe("sign-in", () => {
 const OPTIONS = [
  { id: "anthropic", name: "Anthropic", kind: "browser", suggested: true },
  { id: "openai-codex-device", name: "ChatGPT", kind: "code", suggested: true },
  { id: "openai-codex", name: "ChatGPT", kind: "browser", suggested: true },
  { id: "github-copilot", name: "GitHub Copilot", kind: "code", suggested: true },
  { id: "cerebras", name: "Cerebras", kind: "key" },
 ];
 const CLAUDE = { id: "s1", provider: "anthropic", state: "waiting", url: "https://claude.example/authorize", input: { kind: "code", prompt: "Paste" }, callback: { port: 54545, path: "/callback" } };
 const KEY = { id: "s2", provider: "cerebras", state: "waiting", input: { kind: "key", prompt: "Key" } };
 const box = () => doc.body.all().find(n => n.tagName === "textarea" && n.className.split(" ").includes("chat-input"))!;
 const type = (text: string) => { box().value = text; box().dispatchEvent(new Event("input")); };
 const send = async (text: string) => { type(text); doc.body.all().find(n => n.getAttribute("aria-label") === "Send reply")!.click(); await settle(); };
 const card = () => withClass(doc.body, "signin-card")[0]!;
 const press = async (text: string) => {
  const found = doc.body.all().find(n => n.tagName === "button" && n.shown() && (n.text().startsWith(text) || n.children.some(c => c.tagName === "strong" && c.text() === text)));
  if (!found) throw new Error(`no button "${text}" in: ${card()?.text()}`);
  found.click(); await settle();
 };
 const args = (method: string) => calls.filter(c => c.method === `Desk.${method}`).map(c => c.args.slice(1));
 const waiting = () => withClass(doc.body, "signin-waiting").map(n => withClass(n, "chat-user-content")[0]!.textContent);
 const open = (role: Record<string, Answer> = {}, view: Record<string, unknown> = {}) => openPage("chat", "", topicPage(), { agentSignin: true, setupRequired: "sign_in", ...view }, {
  "Desk.AgentSigninOptions": () => OPTIONS, "Desk.AgentSigninStatus": () => null, "Desk.AgentSigninStart": () => CLAUDE, "Desk.AgentSigninCancel": () => undefined,
  "Desk.ChatPrompt": () => JSON.stringify({ delivery: "submitted" }), ...role,
 });
 const board = async (setupRequired?: string) => {
  page.interactionBoard({ machineID: "m1", session: "", board: { sections: [{ key: "idle", label: "Idle", rows: [{ id: "p1", setupRequired }] }] } } as unknown as Parameters<typeof page.interactionBoard>[0]);
  await settle();
 };
 /** The next look at how the sign-in stands, without its two seconds. */
 const look = async () => { doc.dispatchEvent(new Event("visibilitychange")); await settle(); };

 test("the card shows while omp needs a sign-in, whenever that is, and never for others", async () => {
  await open();
  expect(card().shown()).toBe(true);
  expect(withClass(card(), "signin-tile").map(n => n.text())).toEqual(["CClaudePro or Max plan", "CChatGPTPlus or Pro plan", "A keyMany others"]);
  await board();
  expect(card().shown()).toBe(false);
  await board("sign_in");
  expect(card().shown()).toBe(true);
  await board("setup");
  expect(card().text()).toContain("Open the terminal");
  expect(withClass(card(), "signin-tile")).toHaveLength(0);
  page.closeInteraction(); calls = [];
  await open({}, { agentSignin: undefined });
  expect(card().text()).toContain("Open the terminal");
  expect(args("AgentSigninOptions")).toEqual([]);
  page.closeInteraction();
  await open({}, { harness: "claude" });
  expect(withClass(doc.body, "signin-card")).toHaveLength(0);
  page.closeInteraction(); calls = [];
  // On the web: who may only chat is asked nothing; who may type in the terminal signs in.
  await openChat({ guest: true, setupRequired: "sign_in" }, { entries: [] }, { ownerScope: "chat", chat: { available: true } });
  expect(card().shown()).toBe(false);
  page.closeInteraction(); calls = [];
  await openChat({ guest: true, setupRequired: "sign_in" }, { entries: [] }, { ownerScope: "terminal", chat: { available: true, agentSignin: true } });
  expect(card().shown()).toBe(true);
 });

 test("a message sent meanwhile waits, and goes out once when omp is signed in", async () => {
  let now: unknown = null;
  await open({ "Desk.AgentSigninStatus": () => now });
  await send("Plan the week");
  expect(waiting()).toEqual(["Plan the week"]);
  expect(withClass(doc.body, "chat-send-receipt")[0]!.textContent).toBe("Waits for the sign-in");
  expect(box().value).toBe("");
  await press("Claude");
  expect(args("AgentSigninStart")).toEqual([["anthropic"]]);
  await press("Open the Claude sign-in");
  expect(args("OpenAgentSignin")).toEqual([["s1", CLAUDE.url, CLAUDE.callback]]);
  now = { id: "s1", provider: "anthropic", state: "done" };
  await look();
  // Signed in, and omp still asks: not yet.
  expect(card().text()).toContain("Signed in to Claude");
  expect(args("ChatPrompt")).toEqual([]);
  await board();
  expect(args("ChatPrompt")).toEqual([["Plan the week"]]);
  expect(waiting()).toEqual([]);
  expect(withClass(doc.body, "signin-note")[0]!.text()).toContain("Signed in to Claude");
  await board("sign_in"); await board(); await board();
  expect(args("ChatPrompt")).toHaveLength(1);
 });

 test("in a new chat the Signed in line stands between the message that waited and its answer", async () => {
  let now: unknown = null;
  await open({ "Desk.AgentSigninStatus": () => now });
  await send("Plan the week");
  await press("Claude");
  now = { id: "s1", provider: "anthropic", state: "done" };
  await look(); await board();
  answers["Desk.ChatTranscript"] = () => topicPage({ after: "a2", entries: [ownerPrompt("u1", "Plan the week"), reply("r1", "Here is the plan")] });
  refreshButton().click(); await settle();
  expect(withClass(doc.body, "chat-transcript")[0]!.text()).toMatch(/Plan the week.*Signed in to Claude.*Here is the plan/s);
 });

 test("omp's recap of the last turn does not stand under a message that waits", async () => {
  await open({ "Desk.ChatTranscript": () => topicPage({ entries: [ownerPrompt("u1", "Plan the week"), reply("r1", "Here is the plan")], recap: { turn_id: "r1", text: "Planned the week" } }) });
  expect(withClass(doc.body, "chat-recap")).toHaveLength(1);
  await send("And the next one");
  expect(withClass(doc.body, "chat-recap")).toHaveLength(0);
  await press("Take back"); type("");
  expect(withClass(doc.body, "chat-recap")).toHaveLength(1);
 });

 test("a message that waits is as wide as its text, while it still grows into place", async () => {
  // Laid out 200 wide with 72 of text, and drawn at 96 % as it enters.
  const scale = 0.96, saved = { rect: FakeElement.prototype.getBoundingClientRect, all: FakeElement.prototype.querySelectorAll, range: doc.createRange, style: globalThis.getComputedStyle };
  FakeElement.prototype.querySelectorAll = function (this: FakeElement, selector: string) {
   return selector.startsWith(".chat-user-text") ? withClass(this, "chat-user-text") : saved.all.call(this, selector);
  };
  FakeElement.prototype.getBoundingClientRect = function (this: FakeElement) {
   return this.className.split(" ").includes("chat-user-text") ? { left: 0, top: 0, right: 200 * scale, bottom: 30, width: 200 * scale, height: 30 } : saved.rect.call(this);
  };
  doc.createRange = (() => ({ selectNodeContents() {}, getClientRects: () => [{ right: (14 + 72) * scale }] })) as unknown as typeof doc.createRange;
  globalThis.getComputedStyle = (() => ({ paddingLeft: "14px", paddingRight: "14px", width: "200px", getPropertyValue: () => "" })) as unknown as typeof getComputedStyle;
  try {
   await open();
   await send("hello");
   const bubble = withClass(withClass(doc.body, "signin-waiting")[0]!, "chat-user-text")[0]!;
   expect([bubble.style.width, bubble.children[0]!.style.width].map(width => Math.round(parseFloat(width!)))).toEqual([100, 72]);
   await press("Take back"); type("");
  } finally {
   FakeElement.prototype.getBoundingClientRect = saved.rect; FakeElement.prototype.querySelectorAll = saved.all; doc.createRange = saved.range; globalThis.getComputedStyle = saved.style;
  }
 });

 test("a waiting message is taken back, and survives leaving the chat", async () => {
  await open();
  await send("First"); await send("Second");
  expect(waiting()).toEqual(["First\n\nSecond"]);
  page.closeInteraction();
  await open();
  expect(waiting()).toEqual(["First\n\nSecond"]);
  expect(box().value).toBe("");
  await press("Take back");
  expect(waiting()).toEqual([]);
  expect(box().value).toBe("First\n\nSecond");
  await board();
  expect(args("ChatPrompt")).toEqual([]);
 });

 test("a message whose sending fails after the sign-in is back in the box", async () => {
  await open({ "Desk.ChatPrompt": () => { throw new Error("herdr: agent_blocked: busy"); } });
  await send("Plan the week");
  await board();
  expect(args("ChatPrompt")).toHaveLength(1);
  expect(waiting()).toEqual([]);
  expect(box().value).toBe("Plan the week");
 });

 test("a sign-in that runs already goes on when the chat opens", async () => {
  await open({ "Desk.AgentSigninStatus": () => CLAUDE });
  expect(card().text()).toContain("Open the Claude sign-in");
  expect(args("AgentSigninStart")).toEqual([]);
 });

 test("a key shows nowhere and leaves its field as it is handed over", async () => {
  const answer = Promise.withResolvers<unknown>();
  await open({ "Desk.AgentSigninStart": () => KEY, "Desk.AgentSigninSubmit": () => answer.promise });
  await press("A key"); await press("Cerebras");
  const field = card().all().find(n => n.tagName === "input")!;
  expect((field as unknown as { type: string }).type).toBe("password");
  field.value = " key-123 ";
  field.dispatchEvent(new Event("input"));
  await press("Continue");
  expect(args("AgentSigninSubmit")).toEqual([["s2", "key-123"]]);
  expect(field.value).toBe("");
  expect([...stored.values()].join()).not.toContain("key-123");
  answer.resolve({ ...KEY, input: { ...KEY.input, retry: true } }); await settle();
  expect(card().text()).toContain("did not take that key");
  expect(card().all().find(n => n.tagName === "input")!.value).toBe("");
 });

 test("a failed sign-in offers another try, and ChatGPT its other way", async () => {
  const failed = { id: "s3", provider: "openai-codex-device", state: "failed", error: { code: "expired" } };
  await open({ "Desk.AgentSigninStart": (_token, provider) => provider === "openai-codex-device" ? failed : { ...CLAUDE, provider } });
  await press("ChatGPT");
  expect(card().text()).toContain("took too long");
  await press("Try again");
  await press("Use the browser instead");
  expect(args("AgentSigninStart")).toEqual([["openai-codex-device"], ["openai-codex-device"], ["openai-codex"]]);
  expect(card().text()).toContain("Open the ChatGPT sign-in");
 });

 test("Cancel and another AI end the sign-in that runs; a message goes on waiting", async () => {
  await open();
  await send("Plan the week");
  await press("Claude"); await press("Choose another AI");
  expect(args("AgentSigninCancel")).toEqual([["s1"]]);
  expect(withClass(card(), "signin-tile").length).toBeGreaterThan(0);
  await press("Claude"); await press("Cancel");
  expect(args("AgentSigninCancel")).toEqual([["s1"], ["s1"]]);
  expect(waiting()).toEqual(["Plan the week"]);
  await press("Take back");
  await press("Choose");
  // Cancelled while it starts: ended as soon as its id is known.
  const start = Promise.withResolvers<unknown>();
  answers["Desk.AgentSigninStart"] = () => start.promise;
  await press("Claude"); await press("Cancel");
  start.resolve({ ...CLAUDE, id: "s9" }); await settle();
  expect(args("AgentSigninCancel").at(-1)).toEqual(["s9"]);
 });

 test("GitHub's company question is answered by itself, once", async () => {
  const question = { id: "s4", provider: "github-copilot", state: "waiting", input: { kind: "text", prompt: "GitHub Enterprise domain" } };
  await open({ "Desk.AgentSigninStart": () => question, "Desk.AgentSigninStatus": () => question, "Desk.AgentSigninSubmit": () => question });
  // The running one is resumed, and answered.
  expect(args("AgentSigninSubmit")).toEqual([["s4", ""]]);
  await look();
  expect(args("AgentSigninSubmit")).toHaveLength(1);
  expect(card().text()).toContain("GitHub Enterprise domain");
 });

 test("another AI's text question is shown, and Continue works with an empty field", async () => {
  const question = { id: "s5", provider: "cerebras", state: "waiting", input: { kind: "text", prompt: "Account ID" } };
  await open({ "Desk.AgentSigninStatus": () => question, "Desk.AgentSigninSubmit": () => ({ ...question, state: "working", input: undefined }) });
  expect(args("AgentSigninSubmit")).toEqual([]);
  expect(card().text()).toContain("Account ID");
  expect(card().all().find(n => n.tagName === "input")).toBeDefined();
  await press("Continue");
  expect(args("AgentSigninSubmit")).toEqual([["s5", ""]]);
 });
});

// "/" in the chat (slashCommands.ts, herdr#1321), on the page that holds it.
describe("slash commands", () => {
 const OPUS = "anthropic/claude-opus-5-6", SONNET = "anthropic/claude-sonnet-5-5";
 const model = (id: string, name: string) => ({ id, name, provider: "anthropic", provider_name: "Claude", thinking: ["low", "high"] });
 const list = (current: string) => ({ type: "agent_commands", signed_in: true, current: { model: current, thinking: "high" }, models: [model(OPUS, "Opus 5.6"), model(SONNET, "Sonnet 5.5")],
  commands: [{ name: "model", kind: "models" }, { name: "compact", kind: "run", interrupts: true }, { name: "rename", hint: "[title]", kind: "run" }] });
 const box = () => doc.body.all().find(n => n.tagName === "textarea" && n.className.split(" ").includes("chat-input"))!;
 const type = (text: string) => { box().value = text; box().dispatchEvent(new Event("input")); };
 const enter = () => { box().dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" })); };
 const ran = () => calls.filter(c => c.method === "Desk.RunAgentCommand").map(c => c.args[1]);
 const drawer = () => withClass(doc.body, "slash-drawer")[0]!;
 const cards = () => withClass(doc.body, "slash-card").map(n => n.text());
 const open = (role: Record<string, Answer>, view: Record<string, unknown> = {}) => openPage("chat", "", topicPage(), { agentCommands: true, ...view }, { "Desk.AgentCommands": () => list(OPUS), ...role });
 /** Past a double press. */
 const later = () => new Promise(resolve => setTimeout(resolve, 320));

 test("the button shows only where the agent takes commands", async () => {
  await open({}, { agentCommands: undefined });
  expect(withClass(doc.body, "composer-slash")).toHaveLength(0);
  page.closeInteraction();
  await open({}, { harness: "claude" });
  expect(withClass(doc.body, "composer-slash")).toHaveLength(0);
  page.closeInteraction();
  await open({});
  expect(withClass(doc.body, "composer-slash")).toHaveLength(1);
 });

 test("a refused or failed command is back in the box, with the reason", async () => {
  for (const error of ["herdr: agent_not_ready: a question is open", "connection lost"]) {
   await open({ "Desk.RunAgentCommand": () => { throw new Error(error); } });
   type("/rename Bakery website"); await settle();
   enter();
   expect(box().value).toBe("");
   await settle();
   expect(ran()).toEqual(["/rename Bakery website"]);
   expect(box().value).toBe("/rename Bakery website");
   expect(drawer().hidden).toBe(true);
   expect(cards()[0]).toContain(error === "connection lost" ? "it may have run" : "Nothing was run");
   page.closeInteraction(); calls = []; stored.clear();
  }
 });

 test("text written meanwhile stays, the failed command on the unsent line", async () => {
  let refuse!: (error: Error) => void;
  await open({ "Desk.RunAgentCommand": () => new Promise((_, reject) => { refuse = reject; }) });
  type("/rename Bakery website"); await settle(); enter(); await settle();
  type("And the prices?");
  refuse(new Error("herdr: agent_not_ready: a question is open")); await settle();
  expect(box().value).toBe("And the prices?");
  expect(doc.body.text()).toContain("Not sent: /rename Bakery website");
 });

 test("leaving the chat while a command runs keeps its text when it fails", async () => {
  let refuse!: (error: Error) => void;
  await open({ "Desk.RunAgentCommand": () => new Promise((_, reject) => { refuse = reject; }) });
  type("/rename Bakery website"); await settle(); enter(); await settle();
  page.closeInteraction();
  refuse(new Error("herdr: agent_not_ready: a question is open")); await settle();
  await open({});
  expect(box().value).toBe("/rename Bakery website");
  expect(drawer().hidden).toBe(true);
 });

 test("a double press neither picks a model nor answers the question before an interruption", async () => {
  await open({ "Desk.RunAgentCommand": () => ({ type: "agent_command_run", status: "done", current: { model: SONNET } }) });
  type("/model"); await settle();
  enter(); enter(); await settle();
  expect(box().value).toBe("/model ");
  expect(ran()).toEqual([]);
  await later();
  type("/model son"); enter(); enter(); await settle();
  expect(ran()).toEqual([`/model ${SONNET}`]);
  expect(cards()[0]).toContain("Sonnet 5.5");
  page.closeInteraction(); calls = []; stored.clear();
  await openPage("chat", "", topicPage({ working: { since_ms: Date.now() } }), { agentCommands: true, group: "working", status: "Working" }, { "Desk.AgentCommands": () => list(OPUS), "Desk.RunAgentCommand": () => ({ type: "agent_command_run", status: "done", current: {} }) });
  await later();
  type("/compact"); await settle();
  enter(); enter(); await settle();
  expect(drawer().text()).toContain("This stops the answer");
  expect(ran()).toEqual([]);
  await later();
  enter(); await settle();
  expect(ran()).toEqual(["/compact"]);
 });

 test("a list read before a switch doesn't bring the old model back", async () => {
  await open({ "Desk.RunAgentCommand": () => ({ type: "agent_command_run", status: "done", current: { model: SONNET, thinking: "high" } }) });
  await later();
  type("/"); await settle(); type("");
  let answer!: (value: unknown) => void;
  answers["Desk.AgentCommands"] = () => new Promise(resolve => { answer = resolve; });
  type("/model son"); await settle(); enter(); await settle();
  expect(ran()).toEqual([`/model ${SONNET}`]);
  answer(list(OPUS)); await settle();
  answers["Desk.AgentCommands"] = () => new Promise(() => {});
  type("/"); await settle();
  expect(withClass(drawer(), "slash-value")[0]!.textContent).toBe("Sonnet 5.5");
 });

 test("a model that isn't in the list is not run", async () => {
  await open({});
  type("/model zzz"); await settle(); enter(); await settle();
  expect(ran()).toEqual([]);
  expect(calls.some(c => c.method === "Desk.ChatPrompt")).toBe(false);
  expect(box().value).toBe("/model zzz");
 });

 test("a list that lands after the chat was left stays with its agent", async () => {
  let answer!: (value: unknown) => void;
  await open({ "Desk.AgentCommands": () => new Promise(resolve => { answer = resolve; }) });
  // An agent whose list was never read: the command waits for it.
  await page.selectInteraction({ ...target, paneID: "p3" } as AgentTarget); await settle();
  type("/rename Bakery"); await settle(); enter(); await settle();
  expect(drawer().text()).toContain("Loading the commands");
  await page.selectInteraction({ ...target, paneID: "p2" } as AgentTarget); await settle();
  type("Hello");
  answer(list(OPUS)); await settle();
  expect(box().value).toBe("Hello");
  expect(ran()).toEqual([]);
  expect(calls.some(c => c.method === "Desk.ChatPrompt")).toBe(false);
 });
});
