import { expect, test } from "bun:test";
import { openGuestShare } from "../src/guestShare";
import { FakeDocument, FakeElement } from "./fakeDom";

// Enter in a text field submits its form (a browser's implicit submission): the form it sits in, if any.
function pressEnter(field: FakeElement): void {
  for (let node = field.parent; node; node = node.parent) {
    if (node.tagName === "form") { node.dispatchEvent(new Event("submit", { cancelable: true })); return; }
  }
}
// Lets the page's pending promise chains (details, the create call, its finally) run; no clock involved.
async function settle(): Promise<void> { for (let i = 0; i < 20; i++) await Promise.resolve(); }

test("the ready invite can't submit again: Enter on its link makes no second CreateGuestInvite call, nor does a double submit while creating", async () => {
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
      if (method === "Desk.CreateGuestInvite") {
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
