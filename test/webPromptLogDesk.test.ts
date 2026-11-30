// Prompt history in the browser (src/web/promptLogDesk.ts): the owner link's herdr read and marked
// as app/desk_prompt_log.go does, a share and an older herdr answering missingFeature so the clock
// stays hidden, and the browser build's Desk offering it (test/webBuildDesk.ts).
import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { EnvelopeMachine } from "../src/webguest/approve";
import { HerdrAPIError } from "../src/webguest/errors";
import { GuestClient } from "../src/web/engine";
import { setLink, type WebLink } from "../src/web/link";
import { SESSION_CHANGED, type OwnerLink } from "../src/web/ownerLink";
import { PROMPT_LOG_LIMIT, promptLogDesk } from "../src/web/promptLogDesk";
import { mergeReads } from "../src/promptLogModel";
import type { PromptLogListEntry, PromptLogPage } from "../src/mygo";

type Call = { method: string; params: Record<string, unknown> };
type Handler = (method: string, params: Record<string, unknown>) => unknown;

const BOARD = "owner:host-1";
const entry: PromptLogListEntry = { id: "pl-2", author: "owner", created_unix_ms: 1_700_000_000_000, needs_you: false, pane_id: "p1", state: "replied", terminal_id: "t1", via: "chat", text: "fix it", reply: "done" };
const listed = { type: "prompt_log_list", entries: [entry], open: 3, unread: 2, revision: 41, next_before_id: "pl-2" };

/** A herdr behind one relay link: ping answers pong (with prompt_log unless told otherwise),
 *  prompt_log.* handler, each recorded. Other groups loaded in this process follow every new link
 *  (Gram's unread count, the account labels): their calls are refused and left out. */
function herdr(handler: Handler, capabilities: Record<string, boolean>) {
 const calls: Call[] = [];
 const web = {
  access: { guestID: "g7", endpoint: { hostID: "host-1" } }, features: () => ({}),
  async call(method: string, params?: unknown) {
   if (method === "ping") return { type: "pong", version: "0.9.9", capabilities };
   if (!method.startsWith("prompt_log.")) throw new HerdrAPIError("owner_forbidden", "not this test's", {});
   const p = (params ?? {}) as Record<string, unknown>;
   calls.push({ method, params: p });
   return await handler(method, p);
  },
  stream() { throw new Error("no streams"); },
 } as unknown as WebLink;
 return { web, calls };
}

/** The owner link's machine, its herdr answering with handler. */
function ownerLink(handler: Handler = () => listed, capabilities: Record<string, boolean> = { prompt_log: true }) {
 const { web, calls } = herdr(handler, capabilities);
 const life = new AbortController();
 const machine: EnvelopeMachine = { hostItemID: "H1", label: "dev2306", relay: "", hostID: "host-1", nodePub: "", grantID: "g1", scope: "chat", expiresUnix: 1_800_000_000 };
 const link: OwnerLink = { machine, board: BOARD, client: new GuestClient(web), signal: life.signal, scope: () => "chat", agents: () => [], relist() {}, watchStart: () => { throw new Error("no starts"); } };
 setLink(web, link);
 return { link, calls, life };
}

/** A share of the same machine (a guest link: no owner context). */
function share() {
 const { web, calls } = herdr(() => listed, { prompt_log: true });
 setLink(web, null);
 return { calls, board: "guest:host-1/g7" };
}

afterEach(() => { setLink(null); });

const page = (over: Partial<PromptLogPage>): PromptLogPage => ({ machineID: BOARD, session: "", entries: [], open: 0, unread: 0, revision: 0, ...over });
const local = { alias: "", label: "This machine" };
/** Whether promptLog.ts shows its clock after reading p (mergeReads' supported for machine ""). */
const clockShown = (p: PromptLogPage) => mergeReads(new Map(), [{ machine: local, guests: false, page: p, pages: 1 }], { machineID: BOARD, session: "" }).supported;

// The subprocess starts Vite on the web config (a few seconds on a loaded machine).
test("the browser build's Desk offers prompt history (the clock and Settings' row show for an owner) and its Open", () => {
 const run = Bun.spawnSync(["bun", resolve(import.meta.dir, "webBuildDesk.ts")], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
 expect(run.stderr.toString()).toBe("");
 expect(JSON.parse(run.stdout.toString())).toEqual({ promptLogOffered: true, activateAgent: true, savedMachines: false });
}, 60_000);

test("a page is herdr's prompt_log.list on the owner link's machine, Go's PromptLogPage shape", async () => {
 const { calls } = ownerLink();
 const newest = await promptLogDesk.promptLog(BOARD, "", "", false, "");
 expect(newest).toEqual(page({ entries: [entry], open: 3, unread: 2, revision: 41, nextBeforeID: "pl-2" }));
 expect(clockShown(newest)).toBe(true);
 // Guests' prompts when asked for, and an older page by the last one's nextBeforeID; the machine
 // itself, never another ("machine" left out, as Go's guestMachineAlias("")).
 await promptLogDesk.promptLog(BOARD, "default", "", true, "pl-2");
 expect(calls).toEqual([
  { method: "prompt_log.list", params: { limit: PROMPT_LOG_LIMIT } },
  { method: "prompt_log.list", params: { limit: 200, include_guests: true, before_id: "pl-2" } },
 ]);
});

test("the last page has no nextBeforeID and entries herdr leaves out read as none", async () => {
 ownerLink(() => ({ type: "prompt_log_list", open: 0, unread: 0, revision: 7 }));
 expect(await promptLogDesk.promptLog(BOARD, "", "", false, "")).toEqual(page({ revision: 7 }));
});

test("a herdr with no prompt log for this browser answers missingFeature: the clock stays hidden", async () => {
 // No prompt_log capability: nothing is asked.
 const old = ownerLink(undefined, {});
 const noCapability = await promptLogDesk.promptLog(BOARD, "", "", false, "");
 expect([noCapability.missingFeature, noCapability.error, old.calls]).toEqual([true, "herdr 0.9.9 does not support prompt_log.list (no prompt_log capability)", []]);
 expect(clockShown(noCapability)).toBe(false);
 // Its owner gate refusing the browser, or herdr not knowing the method.
 for (const error of [new HerdrAPIError("owner_forbidden", "no", {}), new HerdrAPIError("unknown_method", "prompt_log.list", {}),
  new HerdrAPIError("invalid_request", "unknown variant `prompt_log.list`", {}), new HerdrAPIError("unsupported", "no", {})]) {
  ownerLink(() => { throw error; });
  const read = await promptLogDesk.promptLog(BOARD, "", "", false, "");
  expect([error.code, read.missingFeature, clockShown(read)]).toEqual([error.code, true, false]);
 }
 // An unknown variant that isn't the method asked for is another fault (GuestClient's mapError).
 ownerLink(() => { throw new HerdrAPIError("invalid_request", "unknown variant `include_everything`", {}); });
 const other = await promptLogDesk.promptLog(BOARD, "", "", false, "");
 expect([other.missingFeature, other.error, clockShown(other)]).toEqual([undefined, "herdr: invalid_request: unknown variant `include_everything`", undefined]);
});

test("a log that can't be read is an error, not a missing feature: the clock keeps what it had", async () => {
 ownerLink(() => { throw new HerdrAPIError("internal", "disk full", {}); });
 const read = await promptLogDesk.promptLog(BOARD, "", "", false, "");
 expect([read.missingFeature, read.error, read.entries]).toEqual([undefined, "herdr: internal: disk full", []]);
 expect(clockShown(read)).toBeUndefined();
});

test("another board, another machine, no link, or a link changed during the read is refused", async () => {
 await expect(promptLogDesk.promptLog(BOARD, "", "", false, "")).rejects.toThrow("not connected");
 const { calls } = ownerLink();
 await expect(promptLogDesk.promptLog("owner:host-2", "", "", false, "")).rejects.toThrow(SESSION_CHANGED);
 await expect(promptLogDesk.promptLog(BOARD, "work", "", false, "")).rejects.toThrow(SESSION_CHANGED);
 await expect(promptLogDesk.promptLog(BOARD, "", "laptop", false, "")).rejects.toThrow("isn't available in the browser");
 await expect(promptLogDesk.promptLogMarkRead(BOARD, "", "laptop", ["pl-1"], false)).rejects.toThrow("isn't available in the browser");
 expect(calls).toEqual([]);
 // The answer comes after another machine opened: it is not this page's.
 const answer = Promise.withResolvers<unknown>(), sent = Promise.withResolvers<void>();
 ownerLink(() => { sent.resolve(); return answer.promise; });
 const read = promptLogDesk.promptLog(BOARD, "", "", false, "");
 await sent.promise;
 ownerLink();
 answer.resolve(listed);
 await expect(read).rejects.toThrow(SESSION_CHANGED);
});

test("a share reads no prompt history: missingFeature without asking herdr, and nothing to mark", async () => {
 const { calls, board } = share();
 const read = await promptLogDesk.promptLog(board, "", "", false, "");
 expect(read).toEqual({ machineID: board, session: "", entries: [], open: 0, unread: 0, revision: 0, missingFeature: true });
 expect(mergeReads(new Map(), [{ machine: local, guests: false, page: read, pages: 1 }], { machineID: board, session: "" }).supported).toBe(false);
 await expect(promptLogDesk.promptLogMarkRead(board, "", "", ["pl-1"], false)).rejects.toThrow("no prompt history");
 await expect(promptLogDesk.promptLog(BOARD, "", "", false, "")).rejects.toThrow(SESSION_CHANGED);
 await expect(promptLogDesk.promptLog(board, "work", "", false, "")).rejects.toThrow(SESSION_CHANGED);
 expect(calls).toEqual([]);
});

test("mark read sends the ids, or all, to prompt_log.mark_read on the link's machine", async () => {
 const { calls } = ownerLink(() => ({ type: "prompt_log_marked_read", marked: 1, revision: 42 }));
 await promptLogDesk.promptLogMarkRead(BOARD, "", "", ["pl-1", "pl-2"], false);
 await promptLogDesk.promptLogMarkRead(BOARD, "", "", [], true);
 expect(calls).toEqual([
  { method: "prompt_log.mark_read", params: { ids: ["pl-1", "pl-2"] } },
  { method: "prompt_log.mark_read", params: { all: true } },
 ]);
 // A herdr that refuses it says so.
 ownerLink(() => { throw new HerdrAPIError("owner_forbidden", "no", {}); });
 await expect(promptLogDesk.promptLogMarkRead(BOARD, "", "", ["pl-1"], false)).rejects.toThrow("doesn't allow that from a browser");
});
