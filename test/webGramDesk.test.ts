// gramDesk over a scripted WebLink: the review's regressions on the browser Gram (PR #118 L3 review).
import { afterEach, expect, jest, test } from "bun:test";
import { events } from "../src/web/events";
import { fileForPath, registerFiles } from "../src/web/files";
import { beginFolderMembersList, folderMembersListed, GRAM_POLL_BADGE_MS, gramDesk, guestGramDesk, panePromptAttachments } from "../src/web/gram";
import { Composer } from "../src/web/gramCompose";
import { toBase64 } from "../src/web/gramCompose";
import { HerdrAPIError } from "../src/webguest/errors";
import { DOWNLOAD_CHUNK_BYTES } from "../src/web/gramFiles";
import { setLink, type WebLink } from "../src/web/link";
import { setSharedAgents, setView } from "../src/web/view";
import type { GuestAccess } from "../src/web/link";

const access: GuestAccess = {
 guestID: "g1", guestName: "visitor", machineLabel: "box", ownerName: "Owner", agentName: "docs", agentTarget: "t1",
 endpoint: { relay: "wss://relay.invalid", hostID: "h", hostPublicKey: new Uint8Array(32) }, acceptedAt: "2026-11-03T00:00:00Z",
} as GuestAccess;

function fakeLink(handle: (method: string, params: Record<string, unknown>) => unknown, grant: GuestAccess = access): WebLink {
 return {
  access: grant,
  features: () => ({ gram: true, push: false }),
  call: async <T>(method: string, params?: unknown) => handle(method, (params ?? {}) as Record<string, unknown>) as T,
  stream: () => { throw new Error("no streams"); },
 };
}

afterEach(() => { setView(null); setLink(null); setSharedAgents([]); });

test("a sent caption counts as posted, so the page clears it and a retry never sends it again", async () => {
 const c = new Composer(async a => "u-" + a.path, () => {}, () => {});
 const file = (path: string) => ({ path, name: path, mime: "text/plain", isImage: false, size: 1, blob: new Blob(["x"]) });
 c.add([file("a"), file("b")]);
 const posts: string[] = [];
 await c.sendBatch("caption", ["a", "b"], { to: "", replyTo: "" }, async (text, a) => {
  posts.push(a!.path + ":" + text);
  if (a!.path === "b") throw new Error("down");
  return "m-" + a!.path;
 }).catch(() => {});
 expect(c.snapshot().draftPosted).toBe(1);
 // The page cleared its draft (draftPosted moved) and sends again with what it now holds.
 await c.sendBatch("", ["b"], { to: "", replyTo: "" }, async (text, a) => { posts.push(a!.path + ":" + text); return "m-b"; });
 expect(posts).toEqual(["a:caption", "b:", "b:"]);
 expect(c.paths()).toEqual([]);
});

test("a preview of a file listed with an unknown size stops at the first chunk past the preview cap", async () => {
 const big = 16 << 20;
 let chunks = 0;
 setLink(fakeLink((method, params) => {
  if (method === "gram.list") return { messages: [{ id: "m1", direction: "agent_to_owner", from: "docs", text: "", created_unix_ms: 1, read: true, file: { name: "a.png", mime: "image/png", size: 0, sha256: "" } }], has_more: false };
  if (method === "gram.get_file_chunk") {
   chunks++;
   const offset = params.offset as number;
   return { data_base64: toBase64(new Uint8Array(Math.min(DOWNLOAD_CHUNK_BYTES, big - offset))), mime: "image/png", name: "a.png", offset, sha256: "", size: big };
  }
  throw new Error("unexpected " + method);
 }));
 await gramDesk.gramSetVisible!(true);
 await gramDesk.gramRefresh!();
 expect((await gramDesk.gramState!()).messages[0]?.file?.preview).toBe(true);
 const result = await gramDesk.gramImage!("m1").then(() => "previewed", (e: Error) => e.message);
 expect(result).toBe("a.png has no preview");
 expect(chunks).toBe(1);
 await gramDesk.gramSetVisible!(false);
});

// Reviews of #201 and #203: a Chat attachment names its file by Gram message id only, so it must
// open whether or not Gram has loaded that message; herdr's first chunk gives its name and size.
// This host refuses gram.list, so Gram never holds the message. That chunk can outlast the click's
// user activation, so a save never waits on a picker (Chromium refuses it then): the file
// downloads in memory, reusing the chunk already read. A failure stays out of Gram's banner.
test("a Chat attachment saves a file whose message Gram never loaded, without a picker", async () => {
 const pdf = new Uint8Array(DOWNLOAD_CHUNK_BYTES + 10).map((_, i) => i % 251);
 const offsets: number[] = [];
 let refuse = false;
 setLink(fakeLink((method, params) => {
  if (method !== "gram.get_file_chunk" || params.id !== "gram-doc") throw new Error("unexpected " + method);
  if (refuse) throw new HerdrAPIError("guest_forbidden", "attachment no longer shared", null);
  const offset = params.offset as number;
  offsets.push(offset);
  return { data_base64: toBase64(pdf.slice(offset, offset + DOWNLOAD_CHUNK_BYTES)), mime: "application/pdf", name: "report.pdf", offset, sha256: "", size: pdf.length };
 }));
 // A picker now would be refused, as Chromium refuses one after activation has expired.
 Reflect.set(globalThis, "showSaveFilePicker", async () => { throw new DOMException("Must be handling a user gesture to show a file picker.", "SecurityError"); });
 const saved: { name: string; blob: Blob }[] = [];
 const blobs = new Map<string, Blob>();
 const createObjectURL = URL.createObjectURL, revokeObjectURL = URL.revokeObjectURL;
 URL.createObjectURL = (blob: Blob) => { const url = "blob:test/" + blobs.size; blobs.set(url, blob); return url; };
 URL.revokeObjectURL = () => {};
 Reflect.set(globalThis, "document", { body: { append() {} }, createElement: () => {
  const a = { href: "", download: "", rel: "", remove() {}, click() { saved.push({ name: a.download, blob: blobs.get(a.href)! }); } };
  return a;
 } });
 try {
  await gramDesk.gramOpenAttachment!("gram-doc");
  expect(saved.map(s => s.name)).toEqual(["report.pdf"]);
  expect(new Uint8Array(await saved[0]!.blob.arrayBuffer())).toEqual(pdf);
  expect(offsets).toEqual([0, DOWNLOAD_CHUNK_BYTES]);
  refuse = true;
  await expect(gramDesk.gramOpenAttachment!("gram-doc")).rejects.toThrow("attachment no longer shared");
  expect((await gramDesk.gramState!()).status ?? "").toBe("");
 } finally {
  Reflect.deleteProperty(globalThis, "showSaveFilePicker"); Reflect.deleteProperty(globalThis, "document");
  URL.createObjectURL = createObjectURL; URL.revokeObjectURL = revokeObjectURL;
 }
});

test("pane attachments release their browser Files once sent", async () => {
 setSharedAgents([{ pane_id: "p1", name: "docs" }]);
 setLink(fakeLink(method => {
  if (method === "gram.upload_chunk") return { type: "ok" };
  if (method === "gram.post") return { message: { id: "posted-1" } };
  if (method === "gram.list") return { messages: [], has_more: false };
  throw new Error("unexpected " + method);
 }));
 const life = new AbortController();
 setView({ token: "v1", paneID: "p1", signal: life.signal });
 const [sent] = registerFiles([new File(["hello"], "a.txt", { type: "text/plain" })]);
 await gramDesk.paneAttachFiles!("v1", "", [sent!]);
 expect(await panePromptAttachments("v1", "look", async () => "ok", "")).toBe("ok");
 expect(fileForPath(sent!)).toBeUndefined();
 // A file staged and then left when the view closes is released too, and so is one never staged.
 const [left, empty] = registerFiles([new File(["x"], "b.txt"), new File([], "empty.txt")]);
 await gramDesk.paneAttachFiles!("v1", "", [left!, empty!]);
 expect(fileForPath(empty!)).toBeUndefined();
 life.abort();
 expect(fileForPath(left!)).toBeUndefined();
});

// #230: the guest Gram's availability is published when the link's sharing changes, not only with
// the unread count: before admission the page saw Gram unshared, and a hidden badge read of an
// empty inbox publishes nothing, so the Gram tab would never appear.
test("Gram sharing that arrives after the page rendered is published while hidden, with nothing unread", async () => {
 jest.useFakeTimers();
 try {
  let gram = false;
  const link = fakeLink(method => {
   if (method === "gram.list") return { messages: [], has_more: false };
   throw new Error("unexpected " + method);
  });
  link.features = () => ({ gram, push: false });
  const seen: boolean[] = [];
  const off = events.guestGramChanged.on(s => seen.push(s.grants[0]?.grant.gram ?? false));
  setLink(link);
  expect((await guestGramDesk.guestGramState!()).grants[0]?.grant.gram).toBe(false);
  gram = true; // the admission's hello
  for (let i = 0; i < 3; i++) {
   jest.advanceTimersByTime(GRAM_POLL_BADGE_MS + 1);
   for (let j = 0; j < 20; j++) await Promise.resolve();
  }
  off();
  expect(seen).toContain(true);
 } finally {
  jest.useRealTimers();
 }
});

// herdrup #723: the page keys a file's transfer state by the id its downloads report
// ("<grant>\x1f<id>"). A Saved row must carry that same id, or the Saved file shows no progress
// and a second click while the first download runs starts another one.
test("a saved file's row carries the id its downloads report, and opens by it", async () => {
 const store = new Map<string, string>();
 (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
 try {
  const text = new TextEncoder().encode("report");
  setLink(fakeLink((method, params) => {
   if (method === "gram.list") return { messages: [{ id: "gram-file", direction: "agent_to_owner", from: "docs", text: "", created_unix_ms: 1, read: true, file: { name: "report.txt", mime: "text/plain", size: text.length, sha256: "" } }], has_more: false };
   if (method === "gram.get_file_chunk") return { data_base64: toBase64(text), mime: "text/plain", name: "report.txt", offset: params.offset as number, sha256: "", size: text.length };
   throw new Error("unexpected " + method);
  }));
  await gramDesk.gramSetVisible!(true);
  await gramDesk.gramRefresh!();
  const shown = (await guestGramDesk.guestGramState!()).grants[0]!.gram.messages[0]!.id;
  await gramDesk.gramSetSaved!(shown, true);
  const saved = (await guestGramDesk.guestGramState!()).saved;
  expect(saved.map(s => s.id)).toEqual([shown]);
  expect((await gramDesk.gramSaved!()).map(s => s.id)).toEqual([shown]);
  const reported: string[] = [];
  const off = events.gramDownload.on(ev => reported.push(ev.id));
  await gramDesk.gramOpenFile!(saved[0]!.id).catch(() => {});
  off();
  expect(reported.length).toBeGreaterThan(0);
  expect(new Set(reported)).toEqual(new Set([saved[0]!.id]));
  await gramDesk.gramSetSaved!(saved[0]!.id, false);
  expect((await guestGramDesk.guestGramState!()).saved).toEqual([]);
  await gramDesk.gramSetVisible!(false);
 } finally {
  delete (globalThis as { localStorage?: unknown }).localStorage;
 }
});

const folderAccess = { ...access, folderID: "fld_1", folderName: "lenscale" } as GuestAccess;
const folderReply = (...terminals: string[]) => ({ agents: terminals.map(t => ({ terminal_id: t, name: "enyo", pane_id: "p-" + t })), folder: { id: "fld_1", name: "lenscale", deleted: false } });

// review-1258 B: a folder share's Gram is authorized for its set of member terminals. When the set
// changes, the rows read under the old one go at once and stay gone though the reload fails, and a
// list asked before the change never lands.
test("a folder share's changed members retire its Gram rows, though the reload fails and an older list answers late", async () => {
 const row = { id: "m1", direction: "agent_to_owner", from: "enyo", text: "old", created_unix_ms: 1, read: false };
 let list: () => Promise<unknown> = async () => ({ messages: [row], has_more: false });
 const link = fakeLink(method => {
  if (method === "gram.list") return list();
  if (method === "agent.list") return folderReply("term_a");
  throw new Error("unexpected " + method);
 }, folderAccess);
 setLink(link);
 folderMembersListed(link, beginFolderMembersList(link), folderReply("term_a"));
 await gramDesk.gramSetVisible!(true);
 await gramDesk.gramRefresh!();
 expect((await gramDesk.gramState!()).messages.map(m => m.id)).toEqual(["m1"]);
 const late = Promise.withResolvers<unknown>();
 list = () => late.promise;
 const asked = gramDesk.gramRefresh!().catch(() => {});
 await Promise.resolve();
 // A rename alone is the same scope: nothing goes.
 folderMembersListed(link, beginFolderMembersList(link), { ...folderReply("term_a"), agents: [{ terminal_id: "term_a", name: "enyo-2", pane_id: "p" }] });
 expect((await gramDesk.gramState!()).messages.map(m => m.id)).toEqual(["m1"]);
 folderMembersListed(link, beginFolderMembersList(link), folderReply("term_b"));
 expect((await gramDesk.gramState!()).messages).toEqual([]);
 list = async () => { throw new Error("relay down"); };
 late.resolve({ messages: [row], has_more: false });
 await asked;
 for (let i = 0; i < 20; i++) await Promise.resolve();
 expect((await gramDesk.gramState!()).messages).toEqual([]);
 await gramDesk.gramSetVisible!(false);
});

// review-1101-r2 I2: a folder grant's roster observations apply in the order they were asked. The
// connected share's poll asked while term_b was a member answers after a refresh asked later, which
// saw term_b leave and the folder renamed: the late answer is dropped, so term_b is no recipient
// and the name stays the newest one; an unchanged roster republishes nothing.
test("a folder share's older roster answering after a newer one is dropped", async () => {
 const newer = { ...folderReply("term_a"), folder: { id: "fld_1", name: "renamed", deleted: false } };
 const link = fakeLink(method => {
  if (method === "gram.list") return { messages: [], has_more: false };
  if (method === "agent.list") return newer;
  throw new Error("unexpected " + method);
 }, folderAccess);
 setLink(link);
 const held = beginFolderMembersList(link); // the poll's request, held by the relay
 await guestGramDesk.guestGramRefresh!(); // asks the members anew, after the poll did
 folderMembersListed(link, held, folderReply("term_a", "term_b"));
 const grant = (await guestGramDesk.guestGramState!()).grants[0]!.grant;
 expect(grant.members).toEqual([{ terminal: "term_a", name: "enyo" }]);
 expect(grant.agent).toBe("renamed");
 let published = 0;
 const off = events.guestGramChanged.on(() => { published++; });
 folderMembersListed(link, beginFolderMembersList(link), newer);
 off();
 expect(published).toBe(0);
});

// review-1258 A, review-1101 P1-1: a pane send's files and prompt go to the member terminal the
// view opened on. When the pane shows another member midway the send fails and keeps the files; the
// retry never goes to the pane's new occupant, only to the opened terminal once it is listed again
// (wherever its pane is now).
test("a folder pane's attachments go to the terminal the view opened on, never the pane's new occupant", async () => {
 setSharedAgents([{ pane_id: "p1", name: "enyo", terminal_id: "term_a" }]);
 const posts: string[] = [];
 const link = fakeLink((method, params) => {
  if (method === "gram.upload_chunk") return { type: "ok" };
  if (method === "gram.list") return { messages: [], has_more: false };
  if (method === "gram.post") {
   posts.push(params.to as string);
   // The first post lands; meanwhile the pane now shows another member under the same name.
   if (posts.length === 1) setSharedAgents([{ pane_id: "p1", name: "enyo", terminal_id: "term_b" }]);
   return { message: { id: "posted-" + posts.length } };
  }
  throw new Error("unexpected " + method);
 }, folderAccess);
 setLink(link);
 const life = new AbortController();
 setView({ token: "v1", paneID: "p1", memberTerminal: "term_a", signal: life.signal });
 const files = registerFiles([new File(["a"], "a.txt", { type: "text/plain" }), new File(["b"], "b.txt", { type: "text/plain" })]);
 await gramDesk.paneAttachFiles!("v1", "", files);
 const prompts: string[] = [];
 const submit = async (prompt: string) => { prompts.push(prompt); return "ok"; };
 const first = await panePromptAttachments("v1", "look", submit, "")!.then(() => "sent", (e: Error) => e.message);
 expect(first).toBe("Sent 1 of 2. Couldn't send. Try again.");
 expect(posts).toEqual(["term_a"]);
 expect(prompts).toEqual([]);
 for (const f of files) expect(fileForPath(f)).toBeDefined();
 // term_b now holds the pane address: nothing goes to it.
 const retry = await panePromptAttachments("v1", "look", submit, "")!.then(() => "sent", (e: Error) => e.message);
 expect(retry).toBe("The shared agent is not available for attachments");
 expect(posts).toEqual(["term_a"]);
 expect(prompts).toEqual([]);
 // The opened member is listed again, on another pane: the retry goes to it.
 setSharedAgents([{ pane_id: "p1", name: "enyo", terminal_id: "term_b" }, { pane_id: "p9", name: "enyo", terminal_id: "term_a" }]);
 expect(await panePromptAttachments("v1", "look", submit, "")).toBe("ok");
 expect(posts.every(to => to === "term_a")).toBe(true);
 expect(prompts.length).toBe(1);
 life.abort();
});

// review-1101 P1-1: a folder view with no terminal id never falls back to its pane address.
test("a folder pane without a member terminal refuses its attachments", async () => {
 setSharedAgents([{ pane_id: "p1", name: "enyo", terminal_id: "term_a" }]);
 const posts: string[] = [];
 setLink(fakeLink((method, params) => {
  if (method === "gram.upload_chunk") return { type: "ok" };
  if (method === "gram.post") { posts.push(params.to as string); return { message: { id: "x" } }; }
  throw new Error("unexpected " + method);
 }, folderAccess));
 const life = new AbortController();
 setView({ token: "v1", paneID: "p1", memberTerminal: "", signal: life.signal });
 const attached = await gramDesk.paneAttachFiles!("v1", "", registerFiles([new File(["a"], "a.txt", { type: "text/plain" })])).then(() => "attached", (e: Error) => e.message);
 expect(attached).toBe("The shared agent is not available for attachments");
 expect(panePromptAttachments("v1", "look", async () => "ok", "")).toBeNull();
 expect(posts).toEqual([]);
 life.abort();
});
