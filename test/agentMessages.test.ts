import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { agentMascot, agentMessageRows, foldedText, groupWords, renderAgentMessages, rowsFrom, withoutMark, type AgentMessageView } from "../src/agentMessages";
import { jobWords } from "../src/chatJob";
import { arrivedRows, movedByReader } from "../src/chatMotion";
import { chatStatusLine, type ChatStatusFacts } from "../src/chatStatus";
import { disclosures, drawnRows, openDisclosures } from "../src/chatTail";
import { groupTranscript, type AgentRow, type ChatRow, type Entry, type GroupRow } from "../src/interactionModel";
import type { GitmootMessage } from "../src/mygo";

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>, page: Record<string, unknown> = { document: doc, HTMLElement: FakeElement, HTMLDetailsElement: class {} };
const saved = Object.fromEntries(Object.keys(page).map(name => [name, G[name]]));
beforeAll(() => { Object.assign(G, page); });
afterAll(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete G[name]; else G[name] = value; });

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
 // Three dots are the author's own: the text is whole, joined to the next or last in the note.
 const [dots] = rowsOf(note("n2", part("4", "a", "Let me check it now..."), part("5", "a", "And this..."))) as [Extract<ChatRow, { kind: "messages" }>];
 expect(dots.exchanges[0]!.messages.map(m => [m.text, m.truncated])).toEqual([["Let me check it now...", false], ["And this...", false]]);
});

test("an answer stands once, in the last note before it that names its message", () => {
 const rows = rowsOf(
  note("n1", part("5", "isim", "Question?")),
  step("s1", { id: "9", to: "isim", reply_to: "5", text: "Yes." }),
  note("n2", part("5", "isim", "Question?"), part("6", "isim", "Next.")),
 );
 expect(rows.flatMap(row => row.kind === "messages" ? [[row.id, row.exchanges.flatMap(e => e.answers.map(a => a.id))]] : [])).toEqual([["n1", ["9"]], ["n2", []]]);
});

test("a long text folds between words; one barely longer shows whole", () => {
 const long = foldedText("word ".repeat(60));
 expect(long.folded).toBe(true);
 expect(long.text).toMatch(/word…$/);
 expect(foldedText("x".repeat(150)).folded).toBe(false);
});

test("a name always gets the same mascot, on every app", () => {
 // The iPhone app pins the same names.
 expect(["isim", "jarvis", "herdrup-ci"].map(agentMascot)).toEqual(["drop", "herdy", "cub"]);
});

const full = (id: string, message: string) => ({ id, message }) as GitmootMessage;
function view(over: Partial<AgentMessageView> = {}): AgentMessageView {
 return {
  name: "me", pictures: true, face: () => document.createElement("img"), load: null, loaded: () => undefined, unfolded: new Set(), open: () => undefined,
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

test("a task's mark is told in words: alone it is a quiet update, with a text it heads the text", () => {
 const rows = rowsOf(note("n1", part("1", "isim", "[org:directive-ack id=7 by=isim]")), step("s1", { id: "9", to: "ci", text: "Go." }), note("n2", part("2", "isim", "[org:directive-done id=7 by=isim] Both runs are green.")));
 expect(rows.map(row => row.kind)).toEqual(["quiet", "work", "sent", "messages"]);
 const quiet = renderAgentMessages(rows[0] as AgentRow, view()), done = renderAgentMessages(rows[3] as AgentRow, view());
 expect((quiet as unknown as FakeElement).text()).toContain("isim accepted the task");
 expect([find(done, "chat-agent-mark")[0]!.text(), find(done, "chat-agent-text")[0]!.text()]).toEqual(["Finished the task", "Both runs are green."]);
 // A mark that asks for something is never folded away (#1615).
 const asks = rowsOf(note("n3", part("3", "isim", "[org:escalate to=me from=isim]")));
 expect(asks.map(row => row.kind)).toEqual(["messages"]);
 expect(find(renderAgentMessages(asks[0] as AgentRow, view()), "chat-agent-mark")[0]!.text()).toBe("Needs a decision");
 // A quiet message that only happens to say the same words is no mark.
 expect((renderAgentMessages(rowsOf(note("n4", part("4", "isim", "New task", QUIET)))[0] as AgentRow, view()) as unknown as FakeElement).text()).toContain("1 quiet update");
 // Only a mark at the start is one; a text that names a mark stays whole.
 expect(withoutMark("See [org:directive-ack id=7 by=isim] above")).toEqual({ text: "See [org:directive-ack id=7 by=isim] above" });
 expect(withoutMark("[org:something-new to=me] Hello")).toEqual({ text: "Hello" });
});

test("only a sender writing on right after keeps one name for both messages", () => {
 const at = (entry: Entry, minutes: number) => ({ ...entry, ts_ms: 1_000_000 + minutes * 60_000 });
 const goesOn = (...entries: Entry[]) => rowsOf(...entries).map(row => row.kind === "messages" && !!row.goesOn);
 const one = at(note("n1", part("1", "isim", "One.")), 0);
 expect(goesOn(one, at(note("n2", part("2", "isim", "Two.")), 1))).toEqual([false, true]);
 expect(goesOn(one, at(note("n2", part("2", "ci", "Two.")), 1))).toEqual([false, false]);
 expect(goesOn(one, at(note("n2", part("2", "isim", "Two.")), 9))).toEqual([false, false]);
 // A long run names its sender again every five minutes, and at the top of what is drawn (#1614).
 const run = rowsOf(one, ...[3, 6, 9].map((minute, i) => at(note(`n${i + 2}`, part(`${i + 2}`, "isim", "More.")), minute)));
 const names = (rows: ChatRow[]) => rows.map(row => row.kind === "messages" && !row.goesOn);
 expect(names(run)).toEqual([true, false, true, false]);
 expect(names(rowsFrom(run, 1))).toEqual([true, true, false]);
});

test("only a message that is new moves, not one that gets a line of its own (#1616)", () => {
 const moved: string[] = [], animate = FakeElement.prototype.animate;
 FakeElement.prototype.animate = function (this: FakeElement) { moved.push(this.text()); return animate.call(this); };
 try {
  const two = note("n1", part("5", "ci", "One."), part("6", "ci", "Two.")), shown = view();
  const node = renderAgentMessages(rowsOf(two)[0] as AgentRow, shown);
  renderAgentMessages(rowsOf(two, step("s1", { id: "9", to: "ci", reply_to: "5", text: "Three." }))[0] as AgentRow, shown, node);
  expect(moved.filter(text => text.includes("Two."))).toEqual([]);
  expect(moved.filter(text => text.includes("Three."))).toHaveLength(1);
 } finally { FakeElement.prototype.animate = animate; }
});

test("only rows after the last one that stood have just arrived", () => {
 const rows = ["a", "b", "c", "d"].map(id => { const node = document.createElement("div"); node.dataset.id = id; return node; });
 const arrived = (...stood: string[]) => arrivedRows(new Map(stood.map(id => [id, 1])), rows).map(row => row.dataset.id);
 expect(arrived("a", "b")).toEqual(["c", "d"]);
 // An older page above, and a chat just opened or replaced, move nothing.
 expect(arrived("c", "d")).toEqual([]);
 expect(arrived()).toEqual([]);
 expect(arrived("z")).toEqual([]);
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

test("a message the note gives no sender for never takes another agent's name; its own shows once read", async () => {
 const listed: Entry = { ...note("n1", part("1", "fleetup", "Hello.")), body: `gitmoot reply event for org-reply:me: 2 messages: 1, 2. ${part("1", "fleetup", "Hello.")}` };
 const [row] = rowsOf(listed) as [Extract<ChatRow, { kind: "messages" }>];
 expect(row.exchanges.map(e => [e.from, e.messages.map(m => m.id)])).toEqual([["fleetup", ["1"]], [undefined, ["2"]]]);
 const kept = new Map<string, GitmootMessage>(), faces: string[] = [];
 const over: Partial<AgentMessageView> = {
  face: name => { faces.push(name); return document.createElement("img"); },
  loaded: id => kept.get(id),
  load: async id => { const m = { ...full(id, "JARVIS: The text."), from: "jarvis" }; kept.set(id, m); return m; },
 };
 const node = renderAgentMessages(row, view(over));
 const names = () => find(node, "chat-agent-meta").map(meta => meta.children[0]!.textContent);
 expect(names()).toEqual(["fleetup", "Another agent"]);
 await settle();
 expect(names()).toEqual(["fleetup", "jarvis"]);
 expect(faces.at(-1)).toBe("jarvis");
 expect(find(node, "chat-agent-text")[1]!.text()).toBe("The text.");
 expect(find(renderAgentMessages(row, view()), "chat-agent-meta")[1]!.children[0]!.textContent).toBe("Another agent");
});

test("a reply arriving keeps the row, its bubbles and the reader's focus", () => {
 const long = `${"word ".repeat(60)}end`, arrived = note("n1", part("1", "isim", long), part("2", "isim", long));
 const before = rowsOf(arrived), after = rowsOf(arrived, step("s1", { id: "9", to: "isim", reply_to: "1", text: "Yes." }));
 const shown = view(), node = renderAgentMessages(before[0] as AgentRow, shown);
 doc.body.append(node as unknown as FakeElement);
 const bubbles = find(node, "chat-agent-bubble");
 for (const more of find(node, "chat-agent-more")) {
  more.focus();
  expect(renderAgentMessages(after[0] as AgentRow, shown, node)).toBe(node);
  expect(doc.activeElement).toBe(more);
  expect(find(node, "chat-agent-bubble").filter(b => bubbles.includes(b))).toEqual(bubbles);
  expect(find(node, "own")).toHaveLength(1);
  renderAgentMessages(before[0] as AgentRow, shown, node);
 }
 // Where what the row depends on changed (the pictures came), it is drawn anew.
 expect(renderAgentMessages(before[0] as AgentRow, { ...shown, pictures: false }, node)).not.toBe(node);
 (node as unknown as FakeElement).remove();
});

test("a note sent again keeps its bubble; its name line opens the new note at the new time", () => {
 const opened: Entry[] = [], shown = view({ open: entry => { opened.push(entry); } });
 const first = note("n1", part("1", "isim", "Ping.")), again: Entry = { ...note("n1", part("1", "isim", "Ping."), part("2", "isim", "Pong.")), ts_ms: 3_600_000 };
 const node = renderAgentMessages(rowsOf(first)[0] as AgentRow, shown);
 const meta = find(node, "chat-agent-meta")[0]!, before = meta.text(), kept = find(node, "chat-agent-bubble")[0]!;
 renderAgentMessages(rowsOf(again)[0] as AgentRow, shown, node);
 expect([find(node, "chat-agent-meta")[0] === meta, find(node, "chat-agent-bubble")[0] === kept, find(node, "chat-agent-bubble").length]).toEqual([true, true, 2]);
 expect(meta.text()).not.toBe(before);
 meta.click();
 expect(opened).toEqual([again]);
});

/** The chat's draw of its message rows: into the rows it shows, or anew, with every block of the
 *  texts (markdown's ":::details", a disclosure without an id of its own) opened again. */
function drawing() {
 const shown = view({ markdown: text => { const box = document.createElement("div"), block = document.createElement("details"); block.title = text; box.append(block); return box; } });
 const list = document.createElement("div");
 const blocks = () => (list as unknown as FakeElement).all().filter(n => n.tagName === "details" && n.title);
 const draw = (rows: ChatRow[], anew = false) => {
  const open = openDisclosures(list), drawn = drawnRows(list);
  list.replaceChildren(...rows.filter(row => row.kind !== "work").map(row => {
   const node = renderAgentMessages(row as AgentRow, shown, anew ? undefined : drawn.get(row.id));
   node.dataset.id = row.id;
   for (const [key, d] of disclosures(node, row.id)) d.open = open.has(key);
   return node;
  }));
  return blocks().filter(d => d.open).map(d => d.title);
 };
 return { draw, block: (text: string) => blocks().find(d => d.title === text)! };
}

test("an opened block in a message stays the open one when an answer with a block joins above it", () => {
 const { draw, block } = drawing(), arrived = note("n1", part("5", "ci", "One."), part("6", "isim", "Two."));
 draw(rowsOf(arrived));
 const second = block("Two."); second.open = true;
 const answered = rowsOf(arrived, step("s1", { id: "9", to: "ci", reply_to: "5", text: "Three." }));
 expect([draw(answered), block("Two.") === second]).toEqual([["Two."], true]);
 expect(draw(answered, true)).toEqual(["Two."]);
});

test("a message two notes name opens its block only where the reader opened it (#1612)", () => {
 const { draw, block } = drawing(), rows = rowsOf(note("n1", part("5", "ci", "Same.")), note("n2", part("6", "isim", "Other."), part("5", "ci", "Same.")));
 draw(rows);
 block("Same.").open = true;
 expect(draw(rows, true)).toEqual(["Same."]);
});

test("an opened block stays open when its message moves to another row (#1607)", () => {
 const { draw, block } = drawing(), one = note("n1", part("5", "ci", "One.", QUIET)), two = note("n2", part("6", "ci", "Two.", QUIET));
 const quiet = rowsOf(one, two), answered = rowsOf(one, two, step("s1", { id: "9", to: "ci", reply_to: "5", text: "Three." }));
 expect([quiet.map(row => row.id), answered.filter(row => row.kind === "quiet").map(row => row.id)]).toEqual([["n1"], ["n2"]]);
 draw(quiet);
 block("Two.").open = true;
 expect(draw(answered)).toEqual(["Two."]);
});

test("texts without a message number keep their own open block", () => {
 const { draw, block } = drawing(), plain = (id: string, body: string): Entry => ({ kind: "note", id, ts_ms: 1000, source: "gitmoot", body });
 const rows = rowsOf(plain("n1", "First text."), plain("n2", "Second text."));
 draw(rows);
 block("Second text.").open = true;
 expect(draw(rows, true)).toEqual(["Second text."]);
});

test("an open quiet fold stays open when an update joins it and when its first one is answered", () => {
 const one = note("n1", part("5", "ci", "Built.", QUIET)), two = note("n2", part("6", "ci", "Shipped.", QUIET)), three = note("n3", part("7", "ci", "Live.", QUIET));
 const shown = view(), node = renderAgentMessages(rowsOf(one, two)[0] as AgentRow, shown);
 const fold = find(node, "chat-quiet")[0] as FakeElement;
 expect(fold.open).toBe(false);
 fold.open = true; fold.dispatchEvent(new Event("toggle"));
 renderAgentMessages(rowsOf(one, two, three)[0] as AgentRow, shown, node);
 expect([find(node, "chat-quiet")[0] === fold, fold.open, find(node, "chat-agent").length]).toEqual([true, true, 3]);
 const answered = rowsOf(one, two, three, step("s1", { id: "9", to: "ci", reply_to: "5" }));
 expect(answered.map(row => row.kind)).toEqual(["messages", "quiet", "work"]);
 const rest = find(renderAgentMessages(answered[1] as AgentRow, shown), "chat-quiet")[0] as FakeElement;
 expect(rest.open).toBe(true);
 rest.open = false; rest.dispatchEvent(new Event("toggle"));
 expect((find(renderAgentMessages(answered[1] as AgentRow, shown), "chat-quiet")[0] as FakeElement).open).toBe(false);
});

test("folded, a run of agent messages is one line that names who wrote; anything else ends the run", () => {
 const rows = agentMessageRows(groupTranscript([
  note("n1", part("1", "ci", "One."), part("2", "isim", "Two.", QUIET)), note("n2", part("3", "ci", "Three.")),
  step("s1", { id: "9", to: "ci", reply_to: "3", text: "Thanks." }, { id: "10", to: "jarvis", text: "Done." }), note("n3", part("4", "isim", "[org:directive-ack id=4 by=isim]")),
 ]), true);
 expect(rows.map(row => row.kind)).toEqual(["group", "work", "group"]);
 const said = (row: GroupRow) => { const { count, who } = groupWords(row, "me", m => m.from!); return [count, who]; };
 expect(said(rows[0] as GroupRow)).toEqual(["4 messages", "with ci and isim"]);
 // What the agent wrote itself after its work joins the run that follows.
 expect(said(rows[2] as GroupRow)).toEqual(["2 messages", "with isim"]);
 const lone = (...entries: Entry[]) => said(agentMessageRows(groupTranscript(entries), true).find(row => row.kind === "group") as GroupRow);
 expect(lone(note("n4", part("5", "isim", "[org:directive-ack id=4 by=isim]")))).toEqual(["", "isim accepted the task"]);
 expect(lone(note("n5", part("6", "a", "1."), part("7", "b", "2."), part("8", "c", "3."), part("9", "d", "4.")))).toEqual(["4 messages", "from a, b and 2 more"]);
 expect(lone(step("s2", { id: "11", to: "jarvis", text: "Done." }))).toEqual(["1 message", "to jarvis"]);
});

test("an open group stays open when a message joins it, and its bubbles stay the same elements", () => {
 const shown = view(), row = (...entries: Entry[]) => agentMessageRows(groupTranscript(entries), true)[0] as AgentRow;
 const one = note("n1", part("1", "ci", "One.")), two = note("n2", part("2", "isim", "Two."));
 const node = renderAgentMessages(row(one), shown) as unknown as FakeElement, fold = find(node, "chat-group")[0] as FakeElement;
 expect(fold.open).toBe(false);
 fold.open = true; fold.dispatchEvent(new Event("toggle"));
 const bubble = find(node, "chat-agent-bubble")[0];
 renderAgentMessages(row(one, two), shown, node as unknown as HTMLElement);
 expect([find(node, "chat-group")[0] === fold, fold.open, find(node, "chat-agent-bubble").length, find(node, "chat-agent-bubble")[0] === bubble]).toEqual([true, true, 2, true]);
 const words = find(node, "chat-group-words")[0] as FakeElement;
 expect([words.text().includes("2 messages"), words.text().includes("from ci and isim")]).toEqual([true, true]);
 // Drawn anew (the chat reopened its page): still open.
 expect((find(renderAgentMessages(row(one, two), shown), "chat-group")[0] as FakeElement).open).toBe(true);
});

test("a background job's line says how it ended", () => {
 const job = (title: string, body: string) => jobWords({ kind: "note", id: "j", ts_ms: 1, source: "async_result", title, body } as Entry);
 const lead = "Resume your work using the result below.\n";
 expect(job("Background job a (…) has completed.", `${lead}exit 0\nexit 1`)).toEqual({ text: "Background job finished", failed: false });
 expect(job("Background job a (…) has completed.", `${lead}exit 101\nerror`)).toEqual({ text: "Background job failed", failed: true });
 expect(job("2 background jobs have completed.", `── Job a (x)\nexit 0\nok\n── Job b (y)\nexit 2\nno`)).toEqual({ text: "2 background jobs finished, 1 failed", failed: true });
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
 expect(chatStatusLine(facts({ checks: [{ ...check("running"), failed: 2, running: 3 }, check("bogus")] }))).toEqual({ dot: "working", text: "1 check running", count: "1 check failed" });
 expect(chatStatusLine(facts({ plan: [plan[0]!] }))).toEqual({ dot: "done", text: "All done", count: "1 of 1" });
 expect(chatStatusLine(facts({ working: false, checks: [check("passed")] }))).toEqual({ dot: "idle", text: "1 check", count: "" });
});

test("a chat that got shorter under its place was not moved by the reader; one standing elsewhere was", () => {
 const box = (scrollTop: number, scrollHeight: number) => ({ scrollTop, scrollHeight, clientHeight: 100 }) as HTMLElement;
 expect([movedByReader(box(500, 600), 500), movedByReader(box(440, 540), 500), movedByReader(box(440, 600), 500), movedByReader(box(400, 540), 500)]).toEqual([false, false, true, true]);
});
