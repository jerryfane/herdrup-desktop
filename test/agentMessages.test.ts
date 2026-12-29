import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { agentMascot, agentMessageRows, foldedText, renderAgentMessages, type AgentMessageView } from "../src/agentMessages";
import { chatStatusLine, type ChatStatusFacts } from "../src/chatStatus";
import { groupTranscript, type ChatRow, type Entry } from "../src/interactionModel";
import type { GitmootMessage } from "../src/mygo";

const doc = new FakeDocument();
const saved = globalThis.document;
beforeAll(() => { (globalThis as Record<string, unknown>).document = doc; });
afterAll(() => { (globalThis as Record<string, unknown>).document = saved; });

const part = (id: string, from: string, text: string, kind = "message") => `message ${id} [${kind}] thread ${id} from ${from}; gitmoot message show ${id}: ${text}`;
const note = (id: string, ...parts: string[]): Entry => ({ kind: "note", id, ts_ms: 1000, source: "gitmoot", body: `gitmoot reply event for org-reply:me: ${parts.join(". ")}` });
const step = (id: string, ...messages_sent: NonNullable<Entry["messages_sent"]>): Entry => ({ kind: "step", id, ts_ms: 2000, status: "done", messages_sent });
const rowsOf = (...entries: Entry[]) => agentMessageRows(groupTranscript(entries, false));
const QUIET = "message, no answer needed";

test("an answer goes under the message it answers, any other sent message after the work that sent it", () => {
 const rows = rowsOf(
  note("n1", part("101", "isim", "First."), part("102", "isim", "Second."), part("103", "jarvis", "Third.")),
  step("s1", { id: "201", to: "isim", reply_to: "101", text: "Yes." }, { id: "202", to: "fleetup", text: "Please look." }, { id: "203", to: "x", reply_to: "999", text: "Late." }),
 );
 expect(rows.map(row => row.kind)).toEqual(["messages", "work", "sent"]);
 const [messages, , sent] = rows as [Extract<ChatRow, { kind: "messages" }>, ChatRow, Extract<ChatRow, { kind: "sent" }>];
 // The answer to 101 stands between 101 and 102, though one agent wrote both.
 expect(messages.exchanges.map(e => [e.from, e.messages.map(m => m.id), e.answers.map(a => a.id)])).toEqual([["isim", ["101"], ["201"]], ["isim", ["102"], []], ["jarvis", ["103"], []]]);
 expect(sent.items.map(item => item.id)).toEqual(["202", "203"]);
});

test("neighbouring updates that need no answer share one row; an answered one stays in full", () => {
 const rows = rowsOf(
  note("n1", part("1", "ci", "Built.", QUIET), part("2", "isim", "Question?")),
  note("n2", part("3", "@system", "Alert.", "notification")),
  note("n3", part("4", "ci", "Answered.", QUIET)),
  step("s1", { id: "9", to: "ci", reply_to: "4" }),
  note("n4", part("5", "ci", "Later.", QUIET)),
 );
 expect(rows.map(row => row.kind === "quiet" ? row.items.map(i => i.message.id) : row.kind)).toEqual(["messages", ["1", "3"], "messages", "work", ["5"]]);
 expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
});

test("only a preview Gitmoot cut counts as cut, and its joining dot is dropped", () => {
 const [row] = rowsOf(note("n1", part("1", "a", "Cut in the mid…"), part("2", "a", "Whole."), part("3", "a", "Last one, whole"))) as [Extract<ChatRow, { kind: "messages" }>];
 expect(row.exchanges[0]!.messages.map(m => [m.text, m.truncated])).toEqual([["Cut in the…", true], ["Whole.", false], ["Last one, whole", false]]);
});

test("a long text folds between words; one barely longer shows whole", () => {
 const long = foldedText("word ".repeat(60));
 expect(long.folded).toBe(true);
 expect(long.text).toMatch(/word…$/);
 expect(foldedText("x".repeat(200)).folded).toBe(false);
});

test("a name always gets the same mascot, on every app", () => {
 // The iPhone app pins the same names.
 expect(["isim", "jarvis", "herdrup-ci"].map(agentMascot)).toEqual(["drop", "herdy", "cub"]);
});

const full = (id: string, message: string) => ({ id, message }) as GitmootMessage;
function view(over: Partial<AgentMessageView> = {}): AgentMessageView {
 return {
  name: "me", face: () => document.createElement("img"), load: null, loaded: () => undefined, unfolded: new Set(), open: () => undefined,
  markdown: text => { const box = document.createElement("div"); box.textContent = text; return box; }, ...over,
 };
}
const find = (node: HTMLElement, cls: string) => (node as unknown as FakeElement).all().filter(n => n.classList.contains(cls));
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("Show more reads a cut message whole, Show less folds it, and a failed read says why", async () => {
 const [row] = rowsOf(note("n1", part("7", "isim", "The start of it all…"))) as [Extract<ChatRow, { kind: "messages" }>];
 const kept = new Map<string, GitmootMessage>();
 let fail = true;
 const node = renderAgentMessages(row, view({
  loaded: id => kept.get(id),
  load: async id => { if (fail) throw new Error("offline"); const m = full(id, `ISIM: ${"whole text ".repeat(30)}`); kept.set(id, m); return m; },
 }));
 const [more] = find(node, "chat-agent-more") as [FakeElement], [text] = find(node, "chat-agent-text") as [FakeElement];
 expect([more.hidden, more.textContent, text.text()]).toEqual([false, "Show more", "The start of it…"]);
 more.click(); await settle();
 expect([more.textContent, find(node, "chat-agent-note")[0]!.textContent]).toEqual(["Show more", "offline"]);
 fail = false;
 more.click(); await settle();
 // The sender's own name in front is dropped: it stands above the bubble.
 expect(text.text().startsWith("whole text")).toBe(true);
 expect(more.textContent).toBe("Show less");
 more.click();
 expect(text.text()).toMatch(/…$/);
});

test("a sent message without its text is read by itself; where it cannot be read the bubble says so", async () => {
 const row: ChatRow = { kind: "sent", id: "sent:1", items: [{ id: "8", to: "isim", ts_ms: 0 }] };
 const kept = new Map<string, GitmootMessage>();
 const node = renderAgentMessages(row, view({ loaded: id => kept.get(id), load: async id => { const m = full(id, "Done."); kept.set(id, m); return m; } }));
 await settle();
 expect(find(node, "chat-agent-text")[0]!.text()).toBe("Done.");
 expect(find(node, "chat-agent-more")[0]!.hidden).toBe(true);
 const refused = renderAgentMessages(row, view());
 expect(find(refused, "chat-agent-note")[0]!.textContent).toBe("This message cannot be shown here.");
});

const facts = (over: Partial<ChatStatusFacts>): ChatStatusFacts => ({ working: true, asking: false, plan: [], agents: [], reviews: [], checks: [], ...over });
const check = (status: string) => ({ id: status, status }) as ChatStatusFacts["checks"][number];

test("the status line names the current step, a question, a failed check, or what still runs", () => {
 const plan = [{ text: "One", status: "completed" }, { text: "Two", status: "pending" }, { text: "Three", status: "in_progress" }];
 expect(chatStatusLine(facts({}))).toBeNull();
 expect(chatStatusLine(facts({ plan }))).toEqual({ dot: "working", text: "Three", count: "1 of 3" });
 expect(chatStatusLine(facts({ plan, working: false, checks: [check("failed")] }))).toEqual({ dot: "idle", text: "Three", count: "1 of 3 · 1 check failed" });
 expect(chatStatusLine(facts({ plan, asking: true }))!.text).toBe("Waiting for your answer");
 expect(chatStatusLine(facts({ plan: [plan[0]!], checks: [check("running"), check("passed"), check("unknown")] }))).toEqual({ dot: "working", text: "1 check running", count: "1 of 1" });
 expect(chatStatusLine(facts({ plan: [plan[0]!] }))).toEqual({ dot: "done", text: "All done", count: "1 of 1" });
 expect(chatStatusLine(facts({ working: false, checks: [check("passed")] }))).toEqual({ dot: "idle", text: "1 check", count: "" });
});
