import { afterEach, expect, test } from "bun:test";
import { gramDesk } from "../src/web/gram";
import { toBase64 } from "../src/web/gramCompose";
import { setLink, type GuestAccess, type WebLink } from "../src/web/link";
import { setSharedAgents, setView } from "../src/web/view";
import { registerFiles } from "../src/web/files";

const access: GuestAccess = {
 guestID: "g1", guestName: "visitor", machineLabel: "box", ownerName: "Owner", agentName: "docs", agentTarget: "t1",
 endpoint: { relay: "wss://relay.invalid", hostID: "h", hostPublicKey: new Uint8Array(32) }, acceptedAt: "2026-11-03T00:00:00Z",
} as GuestAccess;

function fakeLink(gram: boolean, handle: (method: string, params: Record<string, unknown>) => unknown, linkAccess: GuestAccess = access): WebLink {
 return {
  access: linkAccess,
  features: () => ({ gram, push: false }),
  call: async <T>(method: string, params?: unknown) => handle(method, (params ?? {}) as Record<string, unknown>) as T,
  stream: () => { throw new Error("no streams"); },
 };
}

afterEach(() => { setView(null); setLink(null); setSharedAgents([]); });

test("web guest gramAgentFiles requires guestTools and share_gram, then lists, samples, and previews", async () => {
 const body = new TextEncoder().encode("# Web Guest File\n");
 const handle = (method: string) => {
  if (method === "gram.list") {
   return {
    messages: [{
     id: "gram-w1", direction: "agent_to_owner", from: "docs", text: "attached",
     created_unix_ms: 1_700_000_000_000, read: true,
     file: { name: "guide.md", mime: "text/markdown", size: body.length, sha256: "" },
    }],
    has_more: false,
   };
  }
  if (method === "gram.get_file_chunk") {
   return { data_base64: toBase64(body), mime: "text/markdown", name: "guide.md", offset: 0, sha256: "", size: body.length };
  }
  throw new Error("unexpected " + method);
 };

 setSharedAgents([{ pane_id: "p1", name: "docs", terminal_id: "t1" }]);
 const ac = new AbortController();

 // 1. Older server (guestTools false): refuses guest.
 setLink(fakeLink(true, handle));
 setView({ token: "tok-old", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: false });
 await expect(gramDesk.gramAgentFiles!("tok-old", "", 24)).rejects.toThrow("owner agent view");

 // 2. Modern server (guestTools true), share_gram off: returns Unavailable cleanly.
 setLink(fakeLink(false, handle));
 setView({ token: "tok-nogram", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: true });
 const noGram = await gramDesk.gramAgentFiles!("tok-nogram", "", 24);
 expect(noGram.items).toEqual([]);
 expect(noGram.unavailable).toBeTruthy();

 // 3. Modern server (guestTools true) + share_gram on: lists, samples, and previews.
 setLink(fakeLink(true, handle));
 setView({ token: "tok-on", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: true });
 const page = await gramDesk.gramAgentFiles!("tok-on", "", 24);
 expect(page.items.length).toBe(1);
 expect(page.items[0]?.id).toBe("gram-w1");
 expect(page.items[0]?.name).toBe("guide.md");

 const sample = await gramDesk.gramAgentFileSample!("tok-on", "gram-w1");
 expect(sample.kind).toBe("text");
 expect(sample.text).toContain("Web Guest File");

 const preview = await gramDesk.gramAgentFilePreview!("tok-on", "gram-w1");
 expect(preview.name).toBe("guide.md");
 expect(atob(preview.dataBase64)).toBe("# Web Guest File\n");
});

test("web guest paneAttachFiles works without share_gram only when guestTools is true", async () => {
 setSharedAgents([{ pane_id: "p1", name: "docs", terminal_id: "t1" }]);
 const ac = new AbortController();
 const paths = registerFiles([new File(["hello"], "note.txt", { type: "text/plain" })]);

 setLink(fakeLink(false, (method) => {
  if (method === "gram.upload_chunk") return { type: "ok" };
  return { type: "ok" };
 }));

 // Without guestTools and without share_gram: refuses.
 setView({ token: "tok-a-off", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: false });
 await expect(gramDesk.paneAttachFiles!("tok-a-off", "", paths)).rejects.toThrow("not shared");

 // With guestTools and without share_gram: succeeds.
 setView({ token: "tok-a-on", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: true });
 await expect(gramDesk.paneAttachFiles!("tok-a-on", "", paths)).resolves.toBeUndefined();
});

test("web folder guest gramAgentFiles filters by full sender identity and lists nothing when agent has no listed name", async () => {
 const file = { name: "note.txt", mime: "text/plain", size: 5, sha256: "" };
 const messages = [
  { id: "gram-local", direction: "agent_to_owner", from: "docs", created_unix_ms: 1_700_000_000_006, file },
  { id: "gram-fed-slash", direction: "agent_to_owner", from: "peer/docs", created_unix_ms: 1_700_000_000_005, file },
  { id: "gram-fed-label", direction: "agent_to_owner", from: "docs", machine_label: "peer", created_unix_ms: 1_700_000_000_004, file },
  { id: "gram-other", direction: "agent_to_owner", from: "other", created_unix_ms: 1_700_000_000_003, file },
  { id: "gram-to-empty-grabbed", direction: "owner_to_agent", from: "owner", to: "", grabbed_by: "docs", created_unix_ms: 1_700_000_000_002, file },
  { id: "gram-to-fed", direction: "owner_to_agent", from: "owner", to: "peer/docs", created_unix_ms: 1_700_000_000_001, file },
 ];
 const handle = (method: string) => {
  if (method === "gram.list") return { messages, has_more: false };
  throw new Error("unexpected " + method);
 };
 const ac = new AbortController();
 setLink(fakeLink(true, handle, { ...access, folderID: "f1" } as GuestAccess));

 // 1. Unnamed agent: lists nothing rather than everything.
 setSharedAgents([{ pane_id: "p1", name: "", terminal_id: "t1" }]);
 setView({ token: "tok-unnamed", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: true });
 const unnamed = await gramDesk.gramAgentFiles!("tok-unnamed", "", 24);
 expect(unnamed.items).toEqual([]);

 // 2. Named local agent: only exact local conversation matches (rejects federated peer/docs, machine_label, other; falls through empty to -> grabbed_by).
 setSharedAgents([{ pane_id: "p1", name: "docs", terminal_id: "t1" }]);
 setView({ token: "tok-named", paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: true });
 const named = await gramDesk.gramAgentFiles!("tok-named", "", 24);
 expect(named.items.map(i => i.id)).toEqual(["gram-local", "gram-to-empty-grabbed"]);
});

test("web single-agent guest gramAgentFiles lists the guest's own uploads, which herdr projects without a recipient", async () => {
 const file = { name: "note.txt", mime: "text/plain", size: 5, sha256: "" };
 const messages = [
  { id: "gram-from-agent", direction: "agent_to_owner", from: "docs", created_unix_ms: 1_700_000_000_002, file },
  { id: "gram-guest-upload", direction: "owner_to_agent", from: "visitor", created_unix_ms: 1_700_000_000_001, file },
 ];
 const handle = (method: string) => {
  if (method === "gram.list") return { messages, has_more: false };
  throw new Error("unexpected " + method);
 };
 const ac = new AbortController();
 setLink(fakeLink(true, handle));
 for (const name of ["docs", ""]) {
  setSharedAgents([{ pane_id: "p1", name, terminal_id: "t1" }]);
  setView({ token: `tok-single-${name}`, paneID: "p1", signal: ac.signal, shareDetails: null, guestTools: true });
  const page = await gramDesk.gramAgentFiles!(`tok-single-${name}`, "", 24);
  expect(page.items.map(i => i.id)).toEqual(["gram-from-agent", "gram-guest-upload"]);
 }
});
