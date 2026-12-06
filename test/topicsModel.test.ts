// The Topics view's decisions (src/topicsModel.ts), against herdrup #745: TopicsView.swift
// (sections, pill, search), HerdrKit AgentTopics.swift (ordering) and ChatPreference.swift.
import { expect, test } from "bun:test";
import { choiceOf, inboxVisible, mayNavigate, draftHasContent, draftMatches, draftRowTitle, draftStartable, foldKey, foldShortcutLabel, inboxSelected, isFoldShortcut, listedTopics, nextTopicsOffer, orderedTopics, picked, withSidebar, renameSavable, seededTopics, topicSendDelivery, topicsShown, resolvedChoice, searchTopics, sendNote, statusDot, statusText, topicSections, topicsNotOffered, topicsProblem, topicTitle, topicWorking, type TopicInfo } from "../src/topicsModel";

const topic = (id: string, over: Partial<TopicInfo> = {}): TopicInfo => ({
 topic_id: id, title: id, state: "idle", turns: 1, queued: 0, created_unix_ms: 0, last_activity_unix_ms: 0, ...over,
});

test("open topics by last activity, newest first, then the closed ones; rows without an id dropped", () => {
 const list = [
  topic("old", { last_activity_unix_ms: 100 }),
  topic("closed-new", { state: "closed", last_activity_unix_ms: 900 }),
  topic("new", { last_activity_unix_ms: 500 }),
  topic("", { last_activity_unix_ms: 999 }),
  topic("started", { created_unix_ms: 700 }),
  topic("closed-old", { state: "closed", last_activity_unix_ms: 200 }),
  topic("b-tie", { last_activity_unix_ms: 100 }),
 ];
 expect(orderedTopics(list).map(t => t.topic_id)).toEqual(["started", "new", "b-tie", "old", "closed-new", "closed-old"]);
});

test("open topics fall under Today, This week and Earlier by local day; closed ones under Closed", () => {
 const now = new Date(2026, 10, 19, 15, 0);
 const at = (y: number, m: number, d: number, h = 9) => new Date(y, m, d, h).getTime();
 const sections = topicSections([
  topic("today", { last_activity_unix_ms: at(2026, 10, 19, 0) }),
  topic("six-days", { last_activity_unix_ms: at(2026, 10, 13) }),
  topic("seven-days", { last_activity_unix_ms: at(2026, 10, 12, 23) }),
  topic("gone", { state: "closed", last_activity_unix_ms: at(2026, 10, 19) }),
 ], now);
 expect(sections.map(s => [s.id, s.topics.map(t => t.topic_id)])).toEqual([
  ["Today", ["today"]], ["This week", ["six-days"]], ["Earlier", ["seven-days"]], ["Closed", ["gone"]],
 ]);
 expect(topicSections([topic("x", { last_activity_unix_ms: now.getTime() })], now).map(s => s.id)).toEqual(["Today"]);
});

test("the status reads the state, with what waits; the activity indicator while working, a dot while idle", () => {
 expect([statusText(topic("a", { state: "running" })), statusDot(topic("a", { state: "running" }))]).toEqual(["Working", "working"]);
 expect([statusText(topic("a", { state: "starting" })), statusDot(topic("a", { state: "starting" }))]).toEqual(["Starting", "working"]);
 expect([statusText(topic("a", { state: "idle", queued: 2 })), statusDot(topic("a"))]).toEqual(["Idle · 2 queued", "idle"]);
 expect([statusText(topic("a", { state: "dead" })), statusDot(topic("a", { state: "dead" }))]).toEqual(["Stopped", null]);
 expect([statusText(topic("a", { state: "closed" })), statusDot(topic("a", { state: "closed" }))]).toEqual(["Closed", null]);
 expect([statusText(topic("a", { state: "unknown" })), statusDot(topic("a", { state: "unknown" }))]).toEqual([null, null]);
});

test("⌥⌘T (Ctrl+Alt+T off the Mac) folds the column, by key position, not by the letter Option types", () => {
 const key = (over: Partial<KeyboardEvent>) => ({ metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, code: "KeyT", ...over });
 expect(isFoldShortcut(key({ metaKey: true }))).toBe(true);
 expect(isFoldShortcut(key({ ctrlKey: true }))).toBe(true);
 expect(isFoldShortcut(key({ metaKey: true, altKey: false }))).toBe(false);
 expect(isFoldShortcut(key({ metaKey: true, shiftKey: true }))).toBe(false);
 expect(isFoldShortcut(key({ altKey: true }))).toBe(false);
 expect(isFoldShortcut(key({ metaKey: true, code: "KeyY" }))).toBe(false);
 expect([foldShortcutLabel(true), foldShortcutLabel(false)]).toEqual(["⌥⌘T", "Ctrl+Alt+T"]);
});

test("the fold key toggles once per press, swallows its auto-repeat, and passes through where nothing folds", () => {
 const press = { metaKey: true, ctrlKey: false, altKey: true, shiftKey: false, code: "KeyT", repeat: false };
 expect(foldKey(press, true)).toBe("toggle");
 expect(foldKey({ ...press, repeat: true }, true)).toBe("swallow");
 expect(foldKey(press, false)).toBe(null);
 expect(foldKey({ ...press, repeat: true }, false)).toBe(null);
 expect(foldKey({ ...press, code: "KeyY" }, true)).toBe(null);
});

test("search matches the title or the newest step, ignoring case; a blank query keeps everything", () => {
 const list = [topic("1", { title: "Q4 board pack" }), topic("2", { title: "Diokan", last_activity: "Read the BOARD minutes" }), topic("3", { title: "Trip" })];
 expect(searchTopics(list, "  board ").map(t => t.topic_id)).toEqual(["1", "2"]);
 expect(searchTopics(list, "").length).toBe(3);
 // A topic being renamed stays in its place whether it matches or not.
 expect(searchTopics(list, "board", "3").map(t => t.topic_id)).toEqual(["1", "2", "3"]);
 expect(searchTopics(list, "trip", "1").map(t => t.topic_id)).toEqual(["1", "3"]);
 expect(topicTitle(topic("x", { title: "  " }))).toBe("Untitled topic");
});

test("Topics opens as a sidebar over Chat only where the agent has topics; otherwise Chat, or the terminal without Chat", () => {
 expect(resolvedChoice(choiceOf("topics"), true, true)).toEqual({ mode: "chat", sidebar: true });
 expect(resolvedChoice(choiceOf("topics"), true, false)).toEqual({ mode: "chat", sidebar: false });
 expect(resolvedChoice(choiceOf("topics"), false, false)).toEqual({ mode: "terminal", sidebar: false });
 expect(resolvedChoice(choiceOf("chat"), false, true)).toEqual({ mode: "terminal", sidebar: false });
 expect(resolvedChoice(choiceOf("terminal"), true, true)).toEqual({ mode: "terminal", sidebar: false });
});

test("Chat and Terminal keep the sidebar as it was; the sidebar setter is Topics' one route", () => {
 const closed = choiceOf("chat");
 const open = withSidebar(closed, true);
 expect(open).toEqual({ mode: "chat", sidebar: true });
 expect(withSidebar(open, false)).toEqual({ mode: "chat", sidebar: false });
 expect(picked(open, "chat")).toEqual(open);
 // Terminal keeps the choice; coming back to Chat shows the sidebar again, and opening the sidebar
 // from the terminal brings Chat back rather than closing anything.
 const away = picked(open, "terminal");
 expect(resolvedChoice(away, true, true)).toEqual({ mode: "terminal", sidebar: false });
 expect(picked(away, "chat")).toEqual(open);
 expect(withSidebar(away, true)).toEqual(open);
 expect(withSidebar(picked(closed, "terminal"), true)).toEqual(open);
});

test("the Inbox row is selected whenever no topic and no draft is open, so opening the sidebar starts on the Inbox", () => {
 expect(inboxSelected(null, false)).toBe(true);
 expect(inboxSelected("t1", false)).toBe(false);
 expect(inboxSelected(null, true)).toBe(false);
});

test("refusals in the app's words; only a queued send leaves a note", () => {
 expect(topicsProblem("topics_unreachable")).toBe("Agent not reachable");
 expect(topicsProblem("topic_rejected", "busy")).toBe("The agent refused: busy");
 expect(topicsProblem("topic_rejected")).toBe("The agent refused.");
 expect(topicsProblem("something_new")).toBe("Couldn't reach the agent.");
 // agent_not_found keeps the list (herdr answers it while it briefly can't resolve a busy agent).
 expect([topicsNotOffered("topics_unsupported"), topicsNotOffered("unsupported"), topicsNotOffered("agent_not_found"), topicsNotOffered("topics_unreachable")]).toEqual([true, true, false, false]);
 expect(sendNote("queued")).toBe("Queued: the topic reads it when its current turn ends.");
 expect([sendNote("turn"), sendNote("steered")]).toEqual([null, null]);
});

test("a send herdr refused can be sent again; a timeout, an unknown code or a broken link may have arrived", () => {
 expect(["topic_rejected", "topics_unreachable", "topic_not_found", "agent_not_found", "topics_unsupported", "unsupported"].map(topicSendDelivery)).toEqual(Array(6).fill("refused"));
 expect(["topics_timeout", "something_new", ""].map(topicSendDelivery)).toEqual(["unconfirmed", "unconfirmed", "unconfirmed"]);
});

test("a failed list read keeps Topics for an agent whose session holds topics; only its answer removes it (#250)", () => {
 let offer = { offered: false, refused: false };
 expect(topicsShown(true, offer, true)).toBe(true);
 offer = nextTopicsOffer(offer, { offered: false, loaded: true, problem: "Agent not reachable" });
 expect(topicsShown(true, offer, true)).toBe(true);
 offer = nextTopicsOffer(offer, { offered: true, loaded: true });
 expect(topicsShown(true, offer, false)).toBe(true);
 offer = nextTopicsOffer(offer, { offered: false, loaded: true });
 expect([topicsShown(true, offer, true), topicsShown(true, offer, false)]).toEqual([false, false]);
 // After a refusal, a later failed read does not bring it back.
 offer = nextTopicsOffer(offer, { offered: false, loaded: true, problem: "Couldn't reach the agent." });
 expect(topicsShown(true, offer, true)).toBe(false);
 expect(topicsShown(false, { offered: true, refused: false }, true)).toBe(false);
});

// The owner's report (2026-11-25): only Inbox listed under "The agent didn't answer in time.".
test("the list shows the session file's topics until the agent answers, then the agent's; a stale empty answer is not its word", () => {
 const seeds = seededTopics([{ topicID: "s1", title: "Board pack", createdMs: 2 }, { topicID: "s2", title: "", createdMs: 5 }]);
 expect(seeds.map(t => [t.topic_id, t.title, t.state, statusText(t)])).toEqual([["s2", "", "unknown", null], ["s1", "Board pack", "unknown", null]]);
 const answered = [{ topic_id: "a", title: "A", state: "idle", queued: 0, turns: 1, created_unix_ms: 1, last_activity_unix_ms: 1 }] as TopicInfo[];
 expect(listedTopics(null, seeds)).toEqual(seeds);
 // A first read that failed (a timeout): not offered yet, the seeds stay.
 expect(listedTopics({ offered: false, topics: [] }, seeds)).toEqual(seeds);
 expect(listedTopics({ offered: true, topics: answered }, seeds)).toEqual(answered);
 expect(listedTopics({ offered: true, topics: [], stale: true }, seeds)).toEqual(seeds);
 expect(listedTopics({ offered: true, topics: [] }, seeds)).toEqual([]);
});

test("a topic works while it runs or starts, or its page has a working turn unless dead or closed (#891)", () => {
 expect(["running", "starting", "idle", "dead", "closed", "unknown"].map(state => topicWorking({ state } as TopicInfo, null))).toEqual([true, true, false, false, false, false]);
 expect(topicWorking({ state: "unknown" } as TopicInfo, { working: { intent: "Reading" } })).toBe(true);
 expect(topicWorking({ state: "idle" } as TopicInfo, { working: { intent: "Reading" } })).toBe(true);
 expect(topicWorking({ state: "dead" } as TopicInfo, { working: { intent: "Run command", tool: "run_command", since_ms: 1000 } })).toBe(false);
 expect(topicWorking({ state: "closed" } as TopicInfo, { working: { intent: "Run command", tool: "run_command", since_ms: 1000 } })).toBe(false);
});

test("seed_too_large copy matches iOS and topics_disabled is non-retryable and refused on send", () => {
 expect(topicsProblem("seed_too_large")).toBe("The earlier messages are too long to copy into a new topic. Try again, or start the topic without them.");
 expect(topicsNotOffered("topics_disabled")).toBe(true);
 expect(topicSendDelivery("topics_disabled")).toBe("refused");
});

test("New topic's draft: Start needs both fields, Esc asks once either holds text, its row and search use the title", () => {
 expect([draftStartable("Q4", "Draft it"), draftStartable(" ", "Draft it"), draftStartable("Q4", "\n")]).toEqual([true, false, false]);
 expect([draftHasContent("", " "), draftHasContent("Q4", ""), draftHasContent("", "Draft it")]).toEqual([false, true, true]);
 expect([draftRowTitle("  "), draftRowTitle(" Q4 pack ")]).toEqual(["New topic", "Q4 pack"]);
 expect([draftMatches("", ""), draftMatches("", "q4"), draftMatches("Q4 pack", " q4 "), draftMatches("Q4 pack", "beta")]).toEqual([true, false, true, false]);
});

test("Rename in the row saves only a changed, non-empty title", () => {
 expect([renameSavable("Board pack", "Board pack"), renameSavable(" Board pack ", "Board pack"), renameSavable("  ", "Board pack"), renameSavable("Board pack 2", "Board pack")]).toEqual([false, false, false, true]);
});

test("the sidebar setter is idempotent: opening brings Chat back, closing keeps the view", () => {
 const terminal = { mode: "terminal", sidebar: false } as const;
 const open = withSidebar(terminal, true);
 expect(open).toEqual({ mode: "chat", sidebar: true });
 expect(withSidebar(open, true)).toEqual(open);
 expect(withSidebar(open, false)).toEqual({ mode: "chat", sidebar: false });
 expect(withSidebar(withSidebar(open, false), false)).toEqual({ mode: "chat", sidebar: false });
 expect(withSidebar({ mode: "terminal", sidebar: true }, false)).toEqual({ mode: "terminal", sidebar: false });
});

test("the Inbox is on screen only in shown Chat with no topic over it and no overlaying sidebar open", () => {
 const on = { chat: true, topicOpen: false, sidebar: false, overlays: false, hidden: false };
 expect(inboxVisible(on)).toBe(true);
 expect(inboxVisible({ ...on, sidebar: true })).toBe(true);
 expect(inboxVisible({ ...on, sidebar: true, overlays: true })).toBe(false);
 expect(inboxVisible({ ...on, overlays: true })).toBe(true);
 expect(inboxVisible({ ...on, topicOpen: true })).toBe(false);
 expect(inboxVisible({ ...on, chat: false })).toBe(false);
 expect(inboxVisible({ ...on, hidden: true })).toBe(false);
});

test("a stale async navigation is refused, as is any while Topics is not offered", () => {
 expect([mayNavigate(3, 3, true), mayNavigate(3, 4, true), mayNavigate(3, 3, false)]).toEqual([true, false, false]);
});
