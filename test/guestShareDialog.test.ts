import { expect, test } from "bun:test";
import { openGuestFolderShare, openGuestShare } from "../src/guestShare";
import { Desk } from "../src/mygo";
import { FakeDocument, FakeElement } from "./fakeDom";

// Enter in a text field submits its form (a browser's implicit submission): the form it sits in, if any.
function pressEnter(field: FakeElement): void {
  for (let node = field.parent; node; node = node.parent) {
    if (node.tagName === "form") { node.dispatchEvent(new Event("submit", { cancelable: true })); return; }
  }
}
// Lets the page's pending promise chains (details, the create call, its finally) run; no clock involved.
async function settle(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }

test("the ready invite can't submit again: Enter on its link makes no second create call, nor does a double submit while creating", async () => {
  const globals = globalThis as typeof globalThis & { mygo?: unknown; localStorage?: unknown };
  const previous = { document: globals.document, mygo: globals.mygo, localStorage: globals.localStorage };
  const proto = FakeElement.prototype as unknown as { getContext?: () => unknown };
  const doc = new FakeDocument();
  const gate = Promise.withResolvers<void>();
  const creates: unknown[][] = [];
  globals.document = doc as unknown as Document;
  globals.localStorage = { getItem: () => "Jerry", setItem() {} };
  proto.getContext = () => ({ fillRect() {} });
  globals.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    call: async (method: string, ...args: unknown[]) => {
      if (method === "Desk.GuestShareDetails") return { agentName: "planner", machineLabel: "box" };
      if (method === "Desk.CreateAgentShareLink") {
        creates.push(args);
        await gate.promise;
        return JSON.stringify({ invite: { invite_id: "i1", name: "alex" }, url: "herdrup://guest-invite#x", web_url: "https://relay.example/i/x" });
      }
    },
  };
  try {
    const dialog = openGuestShare("token", "planner") as unknown as FakeElement;
    await settle();
    const name = dialog.all().find(n => n.id === "guest-invite-name")!;
    name.value = "alex"; name.dispatchEvent(new Event("input"));
    pressEnter(name);
    pressEnter(name);
    expect(creates.length).toBe(1);
    gate.resolve(); await settle();
    const link = dialog.querySelector("input.guest-share-link")!;
    expect(link).not.toBeNull();
    pressEnter(link);
    await settle();
    expect(creates.length).toBe(1);
    expect(dialog.all().some(n => n.tagName === "form")).toBe(false);
    // The alert stays last in the body, after the receipt and the link.
    const body = link.parent!;
    expect(body.children.at(-2)?.getAttribute("role")).toBe("alert");
    expect(body.children.at(-1)?.className).toBe("dialog-footer");
  } finally {
    globals.document = previous.document; globals.mygo = previous.mygo; globals.localStorage = previous.localStorage;
    delete proto.getContext;
  }
});

const textOf = (node: FakeElement) => node.all().map(n => n.textContent).join("\n");
/** The dialog after Create link, answered with extra beside the chat invitation. */
async function created(extra: object, run: (dialog: FakeElement, sent: string[]) => void, web = false, open = () => openGuestShare("token", "planner")): Promise<void> {
  const globals = globalThis as typeof globalThis & { mygo?: unknown; localStorage?: unknown; devicePixelRatio?: number };
  const previous = { document: globals.document, mygo: globals.mygo, localStorage: globals.localStorage, devicePixelRatio: globals.devicePixelRatio };
  const proto = FakeElement.prototype as unknown as { getContext?: () => unknown };
  globals.devicePixelRatio = 1;
  const share = Desk.createAgentShareLink, sent: string[] = [];
  globals.document = new FakeDocument() as unknown as Document;
  globals.localStorage = { getItem: () => "Jerry", setItem() {} };
  proto.getContext = () => ({ fillRect() {} });
  if (web) Reflect.deleteProperty(Desk, "createAgentShareLink");
  globals.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    call: async (method: string, ..._args: unknown[]) => {
      if (method === "Desk.GuestShareDetails") return { agentName: "planner", machineLabel: "box" };
      if (method.startsWith("Desk.Create")) {
        sent.push(method);
        return JSON.stringify({ invite: { invite_id: "i1", name: "alex", expires_ms: new Date(2099, 2, 5, 12).getTime() }, url: "herdrup://guest-invite#x", web_url: "https://guest.herdrup.app/i#CODE", ...extra });
      }
    },
  };
  try {
    const dialog = open() as unknown as FakeElement;
    await settle();
    const name = dialog.all().find(n => n.id === "guest-invite-name")!;
    name.value = "alex"; name.dispatchEvent(new Event("input")); pressEnter(name);
    await settle();
    run(dialog, sent);
  } finally {
    globals.document = previous.document; globals.mygo = previous.mygo; globals.localStorage = previous.localStorage; globals.devicePixelRatio = previous.devicePixelRatio;
    Object.assign(Desk, { createAgentShareLink: share });
    delete proto.getContext;
  }
}

test("one joined link for chat and AI apps, with the day it ends", async () => {
  await created({ share_url: "https://mcp.herdrup.app/i/S/CODE" }, dialog => {
    expect((dialog.querySelector("input.guest-share-link") as unknown as HTMLInputElement).value).toBe("https://mcp.herdrup.app/i/S/CODE");
    expect(textOf(dialog)).toContain("Link for alex");
    expect(textOf(dialog)).toContain("Works once. Expires on 5 March");
    expect(textOf(dialog)).not.toContain("Chat only");
  });
});

test("a folder's link is titled for its person too", async () => {
  await created({ share_url: "https://mcp.herdrup.app/i/S/CODE" }, (dialog, sent) => {
    expect(sent).toEqual(["Desk.CreateFolderShareLink"]);
    expect(textOf(dialog)).toContain("Link for alex");
  }, false, () => openGuestFolderShare({ folderID: "f1", folderName: "ops", members: ["planner"], machineLabel: "box", machine: "box" }));
});

test("without the AI app part the chat link stays, with the reason", async () => {
  await created({ share_reason: "Update herdr on this machine to share with AI apps too." }, dialog => {
    expect((dialog.querySelector("input.guest-share-link") as unknown as HTMLInputElement).value).toBe("https://guest.herdrup.app/i/CODE");
    expect(textOf(dialog)).toContain("Chat only. Update herdr on this machine to share with AI apps too.");
  });
});

test("where the app can't do the account calls the dialog makes a chat link and names no AI app", async () => {
  await created({}, (dialog, sent) => {
    expect(sent).toEqual(["Desk.CreateGuestInvite"]);
    expect(textOf(dialog)).not.toMatch(/AI|MCP|Chat only/);
    expect((dialog.querySelector("input.guest-share-link") as unknown as HTMLInputElement).value).toBe("https://guest.herdrup.app/i/CODE");
  }, true);
});
