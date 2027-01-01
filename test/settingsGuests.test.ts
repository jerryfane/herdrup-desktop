// Settings → Shared (src/settingsGuests.ts), shared by the desktop and the web owner: a
// current herdr's guests by person (o1), a person's page (o2) and its Remove confirmation (o3),
// and an older herdr's guests, which name no person, one row each. A minimal fake document stands
// in for the DOM, and the Desk's guest methods are stubbed; both are installed for one case and
// put back after it (withPage).
import { expect, test } from "bun:test";
import { GuestSettings, sharePeople, type Guest } from "../src/settingsGuests";
import { decodeGuestList } from "../src/guestList";
import { Desk, type MCPConnectionMachine, type SharedLink } from "../src/mygo";

class FakeElement {
  id = ""; className = ""; type = ""; disabled = false; hidden = false; checked = false; value = ""; placeholder = ""; autocomplete = "";
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {};
  onclick: ((e: { stopPropagation(): void }) => void) | null = null;
  onchange: (() => void) | null = null; oninput: (() => void) | null = null; onkeydown: (() => void) | null = null;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  readonly attributes = new Map<string, string>();
  #text = "";
  #listeners = new Map<string, (() => void)[]>();
  readonly classList = { add: (c: string) => { this.className += ` ${c}`; }, contains: (c: string) => this.className.split(" ").includes(c) };
  constructor(readonly tagName: string) {}
  get textContent(): string { return this.#text + this.children.map(c => c.textContent).join(""); }
  set textContent(text: string) { this.#text = text; this.children = []; }
  get firstChild() { return this.children[0] ?? null; }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  /** Runs its listeners for type, as the browser does for an event of it. */
  fire(type: string) { for (const f of this.#listeners.get(type) ?? []) f(); }
  append(...nodes: (FakeElement | string)[]) { for (const n of nodes) { const node = typeof n === "string" ? text(n) : n; node.remove(); node.parent = this; this.children.push(node); } }
  prepend(...nodes: FakeElement[]) { for (const n of nodes.reverse()) { n.remove(); n.parent = this; this.children.unshift(n); } }
  insertBefore(node: FakeElement, ref: FakeElement | null) { node.remove(); node.parent = this; const i = ref ? this.children.indexOf(ref) : -1; if (i < 0) this.children.push(node); else this.children.splice(i, 0, node); }
  replaceChildren(...nodes: FakeElement[]) { for (const c of this.children) c.parent = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; } }
  focus() {}
  getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }; }
  showModal() {}
  close() { const fs = this.#listeners.get("close") ?? []; this.#listeners.delete("close"); for (const f of fs) f(); }
  addEventListener(type: string, f: () => void) { this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), f]); }
  removeEventListener() {}
  querySelector(selector: string): FakeElement | null { return this.all().find(e => e.classList.contains(selector.slice(1))) ?? null; }
  /** Every element under this one, depth first. */
  all(): FakeElement[] { return this.children.flatMap(c => [c, ...c.all()]); }
  /** The elements under this one whose own class has cls. */
  having(cls: string): FakeElement[] { return this.all().filter(e => e.classList.contains(cls)); }
  /** The button under this one whose text (or aria-label) is label. */
  button(label: string): FakeElement {
    const found = this.all().find(e => e.tagName === "button" && (e.textContent === label || e.getAttribute("aria-label") === label));
    if (!found) throw new Error(`no button ${label} in: ${this.textContent}`);
    return found;
  }
}
function text(value: string) { const node = new FakeElement("#text"); node.textContent = value; return node; }
const click = (button: FakeElement) => button.onclick!({ stopPropagation() {} });
/** The menus open in the page (role=menu, menu.ts's or another view's). */
const menus = (body: FakeElement) => body.children.filter(e => e.getAttribute("role") === "menu");
/** Chooses the open menu's item named label, as a press on it does; the choice lands a microtask on. */
async function choose(body: FakeElement, label: string) {
  const items = menus(body).flatMap(m => m.all()).filter(e => e.getAttribute("role") === "menuitem" && e.textContent === label);
  if (items.length !== 1) throw new Error(`${items.length} menu items ${label} in: ${menus(body).map(m => m.textContent).join(" | ")}`);
  items[0]!.fire("click");
  await Promise.resolve();
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

type Calls = { method: string; args: unknown[] }[];
/** run with the fake document and window, and the Desk's guest methods answering listing for
 *  machine "" (anything else: no guests), each listing after answers.settingsGuestMachine or
 *  answers.settingsGuestList (default: at once; reads names them in order); every write is
 *  recorded, then answered as answers says (default: done). Put back afterwards. */
type Answer = (...args: unknown[]) => Promise<void>;
async function withPage(listing: { guests: Guest[]; invites?: unknown[]; listedInvites?: unknown[]; links?: SharedLink[]; signedOut?: boolean; onPi?: Guest[]; entries?: unknown[]; error?: string; listed?: unknown }, run: (page: { card: GuestSettings; root: FakeElement; body: FakeElement; calls: Calls; reads: string[]; titles: (string | null)[]; summary: string[]; reported: unknown[] }) => Promise<void>, answers: Record<string, Answer> = {}) {
  const names = ["settingsGuestMachine", "settingsGuestList", "revokeGuestPerson", "removeGuestDevice", "revokeGuestAccess", "setGuestGramSharing", "sharedLinks", "stopSharedLink", "mcpConnectionEditState"] as const;
  const saved = { document: Reflect.get(globalThis, "document"), localStorage: Reflect.get(globalThis, "localStorage"), innerWidth: Reflect.get(globalThis, "innerWidth"), innerHeight: Reflect.get(globalThis, "innerHeight"),
    addEventListener: Reflect.get(globalThis, "addEventListener"), removeEventListener: Reflect.get(globalThis, "removeEventListener"), HTMLElement: Reflect.get(globalThis, "HTMLElement"), desk: Object.fromEntries(names.map(n => [n, Desk[n]])) };
  const body = new FakeElement("body"), calls: Calls = [], reads: string[] = [];
  try {
    Reflect.set(globalThis, "document", { createElement: (tag: string) => new FakeElement(tag), createTextNode: text, body, querySelector: (s: string) => body.querySelector(s), addEventListener() {}, removeEventListener() {} });
    Reflect.set(globalThis, "localStorage", { getItem: () => null, setItem() {} });
    Reflect.set(globalThis, "innerWidth", 1440); Reflect.set(globalThis, "innerHeight", 900);
    Reflect.set(globalThis, "addEventListener", () => {}); Reflect.set(globalThis, "removeEventListener", () => {});
    Reflect.set(globalThis, "HTMLElement", FakeElement);
    const record = (method: string) => async (...args: unknown[]) => { calls.push({ method, args }); await answers[method]?.(...args); };
    Object.assign(Desk, {
      settingsGuestMachine: async (token: string, machine: string) => {
        reads.push("settingsGuestMachine");
        await answers.settingsGuestMachine?.(token, machine);
        // A guest.list that failed comes as Go's SettingsGuestMachine says it: no listing, its error.
        if (machine === "" && listing.error) return JSON.stringify({ error: listing.error, entries: null });
        return JSON.stringify(machine === "" ? { listing: { guests: listing.guests, invites: listing.invites ?? [] }, entries: listing.entries ?? [] } : { listing: { guests: machine === "pi" ? listing.onPi ?? [] : [], invites: [] }, entries: [] });
      },
      // guest.list alone: one that failed throws; listed (when set) answers as its guests, whatever
      // their shape.
      settingsGuestList: async (token: string, machine: string) => {
        reads.push("settingsGuestList");
        await answers.settingsGuestList?.(token, machine);
        if (machine === "" && listing.error) throw new Error(listing.error);
        return JSON.stringify({ guests: machine !== "" ? [] : "listed" in listing ? listing.listed : listing.guests, invites: machine !== "" ? [] : listing.listedInvites ?? listing.invites ?? [] });
      },
      revokeGuestPerson: record("revokeGuestPerson"), removeGuestDevice: record("removeGuestDevice"), revokeGuestAccess: record("revokeGuestAccess"), setGuestGramSharing: record("setGuestGramSharing"),
      sharedLinks: async () => { await answers.sharedLinks?.(); return { links: listing.links ?? [], signedIn: !listing.signedOut }; }, stopSharedLink: record("stopSharedLink"), mcpConnectionEditState: async () => ({ machines: [], others: [] }),
    });
    const titles: (string | null)[] = [], summary: string[] = [], reported: unknown[] = [];
    const glyph = (name: string) => { const g = new FakeElement("span"); g.className = "glyph"; g.dataset.symbol = name; return g as unknown as HTMLElement; };
    const card = new GuestSettings(error => { reported.push(error); }, value => summary.push(value), glyph, title => titles.push(title));
    card.setMachines("hetzner", [], [], "");
    card.setScope("tok");
    await settle();
    await run({ card, root: card.root as unknown as FakeElement, body, calls, reads, titles, summary, reported });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (k !== "desk") Reflect.set(globalThis, k, v);
    Object.assign(Desk, saved.desk);
  }
}

const now = Date.now();
const nike = (id: string, agent: string, created: number): Guest => ({
  guest_id: id, name: "Nike", grant: { terminal_id: "t-" + agent, agent_name: agent }, created_ms: now - created, last_seen_ms: now - 30_000,
  fingerprint: "SHA256:phone", device: "iPhone", revoked: false, share_gram: agent === "enyo", person: "acct-nike", account_bound: true,
  devices: [
    { fingerprint: "SHA256:mac", device: "MacBook", added_ms: now - 500_000, last_seen_ms: now - 7_200_000, removed: false },
    { fingerprint: "SHA256:web", device: "Chrome on macOS", added_ms: now - 400_000, last_seen_ms: now - 86_400_000, removed: false },
  ],
});
const sam: Guest = { guest_id: "sam-1", name: "sam", grant: { terminal_id: "t-enyo", agent_name: "enyo" }, created_ms: now - 900_000, last_seen_ms: now - 7_200_000, fingerprint: "SHA256:sam", device: "iPhone", revoked: false, person: "SHA256:sam", account_bound: false, devices: [] };
const current = { guests: [nike("nike-1", "enyo", 800_000), nike("nike-2", "orgstudio", 700_000), sam], entries: [{ event: "device_added", guest_id: "nike-1", name: "Nike", pane: "t-enyo", ts_ms: now - 60_000, fingerprint: "SHA256:web", text: "Chrome on macOS" }] };
const rowText = (row: FakeElement) => row.having("settings-row-lines")[0]!.children.map(c => c.textContent);

test("a person is one row, whatever their shares and devices (o1)", async () => {
  await withPage(current, async ({ root, summary }) => {
    const rows = root.having("settings-guest-open");
    expect(rows.map(rowText)).toEqual([
      ["Nike", "enyo, orgstudio on hetzner", "Chat", "active now"],
      ["sam", "enyo on hetzner", "Chat", "2 h ago"],
    ]);
    expect(summary.at(-1)).toBe("2 people");
    expect(root.having("settings-guest-log").map(r => r.textContent)).toEqual([expect.stringContaining("Nike added a device")]);
    expect(root.having("settings-guest-log")[0]!.textContent).toContain("Chrome on macOS");
  });
});

test("a person's page lists their agents and devices; Stop sharing asks first, then revokes the person (o2, o3)", async () => {
  await withPage(current, async ({ root, body, calls, titles }) => {
    click(root.having("settings-guest-open")[0]!);
    expect(titles.at(-1)).toBe("Nike");
    const [agents, devices] = root.having("settings-group");
    expect(agents!.having("settings-row-label").map(e => e.textContent).filter(t => t !== "Share Gram")).toEqual(["enyo", "orgstudio"]);
    expect(devices!.having("settings-row-label").map(e => e.textContent)).toEqual(["iPhone", "MacBook", "Chrome on macOS"]);
    expect(devices!.having("settings-guest-more")).toHaveLength(3);
    click(root.button("Stop sharing"));
    const dialog = body.having("settings-guest-confirm")[0]!;
    expect(dialog.textContent).toContain("enyo, orgstudio");
    expect(dialog.textContent).toContain("iPhone, MacBook, Chrome on macOS");
    expect(calls).toEqual([]);
    click(dialog.button("Stop sharing"));
    await settle();
    expect(calls).toEqual([{ method: "revokeGuestPerson", args: ["tok", "", "acct-nike"] }]);
  });
});

test("removing a device takes it off every share of the person that has it; removing an agent revokes that share", async () => {
  await withPage(current, async ({ root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Manage MacBook"));
    await choose(body, "Remove…");
    click(body.having("settings-guest-confirm")[0]!.button("Remove device"));
    await settle();
    expect(calls).toEqual([{ method: "removeGuestDevice", args: ["tok", "", "nike-1", "SHA256:mac"] }, { method: "removeGuestDevice", args: ["tok", "", "nike-2", "SHA256:mac"] }]);
    calls.length = 0;
    click(root.button("Remove orgstudio from Nike"));
    click(body.having("settings-guest-confirm")[0]!.button("Remove"));
    await settle();
    expect(calls).toEqual([{ method: "revokeGuestAccess", args: ["tok", "", "nike-2", false] }]);
    // Back to the list.
    click(root.button("Back to Shared"));
  });
});

// #524 review P2: one share that can't be updated (revoked meanwhile elsewhere, or any refusal)
// doesn't keep the device on the others.
test("removing a device tries every share of the person, and says which ones couldn't be updated", async () => {
  await withPage(current, async ({ root, body, calls, reported }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Manage MacBook"));
    await choose(body, "Remove…");
    click(body.having("settings-guest-confirm")[0]!.button("Remove device"));
    await settle();
    expect(calls.map(c => c.args[2])).toEqual(["nike-1", "nike-2"]);
    expect(reported.map(e => (e as Error).message)).toEqual(["Couldn't remove from enyo: herdr: guest_busy: try again"]);
  }, { removeGuestDevice: async (...args) => { if (args[2] === "nike-1") throw new Error("herdr: guest_busy: try again"); } });
});

// #524 review P3: a removal batch sends on the Settings scope it began in, and no more once it ends.
test("a device removal begun in one Settings scope sends nothing once that scope has ended", async () => {
  const held = Promise.withResolvers<void>();
  await withPage(current, async ({ card, root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Manage MacBook"));
    await choose(body, "Remove…");
    click(body.having("settings-guest-confirm")[0]!.button("Remove device"));
    await settle();
    card.setScope("tok2"); // Settings closed and opened again while the first removal is out
    held.resolve();
    await settle();
    expect(calls.filter(c => c.method === "removeGuestDevice")).toEqual([{ method: "removeGuestDevice", args: ["tok", "", "nike-1", "SHA256:mac"] }]);
  }, { removeGuestDevice: () => held.promise });
});

/** A listing hold: from arm() on, the next listing of machine "" waits for release (started says it
 *  has begun). */
function listingHold() {
  let armed = false, gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  return {
    arm: () => { armed = true; gate = Promise.withResolvers<void>(); },
    release: () => gate.resolve(),
    started: started.promise,
    answer: async (_token: unknown, machine: unknown) => { if (!armed || machine !== "") return; armed = false; started.resolve(); await gate.promise; },
  };
}
/** Turns Nike's first Share Gram switch, which writes and then lists the shares again. */
function switchGram(root: FakeElement) {
  const share = root.all().find(e => e.tagName === "input" && e.getAttribute("aria-label") === "Share Gram with Nike")!;
  share.checked = !share.checked; share.onchange!();
}

// #524/#529 post-merge P3: a menu opened while a refresh's listing is out goes with the rows it was
// opened on when that listing lands; the page then offers the device on the shares it shows now.
test("a device menu opened while the listing is out closes when it lands, and a new one removes the device from the shares shown now", async () => {
  const listing = { guests: [...current.guests] }, hold = listingHold();
  await withPage(listing, async ({ root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    hold.arm(); switchGram(root);
    await hold.started; await settle();
    click(root.button("Manage MacBook"));
    expect(menus(body)).toHaveLength(1);
    // The listing finds a third share of Nike's with the MacBook.
    listing.guests.push(nike("nike-3", "landing", 600_000));
    hold.release();
    await settle();
    expect(menus(body)).toEqual([]);
    click(root.button("Manage MacBook"));
    await choose(body, "Remove…");
    click(body.having("settings-guest-confirm")[0]!.button("Remove device"));
    await settle();
    expect(calls.filter(c => c.method === "removeGuestDevice").map(c => c.args[2])).toEqual(["nike-1", "nike-2", "nike-3"]);
  }, { settingsGuestMachine: (token, machine) => hold.answer(token, machine) });
});

// #535 review (#536 and its P3s): Remove names the shares the shown listing has the device on, and
// Confirm reads them afresh: it removes only when they are still exactly those.
/** Opens the MacBook's removal confirmation from Nike's page; the dialog. */
async function askRemoveMacBook(root: FakeElement, body: FakeElement): Promise<FakeElement> {
  click(root.having("settings-guest-open")[0]!);
  click(root.button("Manage MacBook"));
  await choose(body, "Remove…");
  return body.having("settings-guest-confirm")[0]!;
}
const withMac = (guests: Guest[], on: Record<string, boolean>) => guests.map(g => g.guest_id in on
  ? { ...g, devices: g.devices!.map(d => d.fingerprint === "SHA256:mac" ? { ...d, removed: !on[g.guest_id] } : d) } : g);
const removals = (calls: Calls) => calls.filter(c => c.method === "removeGuestDevice").map(c => c.args[2]);

test("Remove names the device's shares, and Confirm checks them with the list alone, then removes it from all (not another person's on that device)", async () => {
  // Another HerdrUp account signed in on the same MacBook has a share of its own: it isn't Nike's.
  const other: Guest = { ...nike("ana-1", "enyo", 500_000), name: "Ana", person: "acct-ana", fingerprint: "SHA256:mac", device: "MacBook", devices: [] };
  await withPage({ guests: [...current.guests, other] }, async ({ root, body, calls, reads }) => {
    const dialog = await askRemoveMacBook(root, body);
    expect(dialog.textContent).toContain("Nike can no longer open enyo, orgstudio on MacBook.");
    const before = reads.length;
    click(dialog.button("Remove device"));
    await settle();
    expect(removals(calls)).toEqual(["nike-1", "nike-2"]);
    // The check waits on no activity log (guest.audit): the page's refresh after loads that.
    expect(reads.slice(before)).toEqual(["settingsGuestList", "settingsGuestMachine"]);
  });
});

test("Confirm when the shares' listing can't be read sends nothing, says so, and frees the device's button", async () => {
  for (const fails of ["error", "throw"] as const) {
    const listing: { guests: Guest[]; error?: string } = { guests: [...current.guests] };
    let unreadable = false;
    await withPage(listing, async ({ root, body, calls, reported }) => {
      const dialog = await askRemoveMacBook(root, body);
      if (fails === "error") listing.error = "herdr: guest_store_unavailable: try again"; else unreadable = true;
      click(dialog.button("Remove device"));
      await settle();
      expect([fails, removals(calls), body.having("settings-guest-confirm"), reported.map(e => (e as Error).message), root.button("Manage MacBook").disabled])
        .toEqual([fails, [], [], ["Couldn't check MacBook's access. Nothing was removed. Try again."], false]);
    }, { settingsGuestList: async () => { if (unreadable) throw new Error("Settings changed: open it again"); } });
  }
});

// #545 review P3: a listing whose shares aren't a list of shares is unreadable, and the device's
// busy hold ends however the check ends: said, nothing sent, the button free.
test("Confirm when the listing isn't a list of shares takes it as unreadable: says so, sends nothing, frees the device's button", async () => {
  const shapes: unknown[] = [{ guest_id: "nike-1" }, null, [null], [{ name: "Nike" }], [{ guest_id: "nike-1", person: "acct-nike", devices: { fingerprint: "SHA256:mac" } }]];
  for (const listed of shapes) {
    const listing: { guests: Guest[]; listed?: unknown } = { guests: [...current.guests] };
    await withPage(listing, async ({ root, body, calls, reported }) => {
      const dialog = await askRemoveMacBook(root, body);
      listing.listed = listed;
      click(dialog.button("Remove device"));
      await settle();
      expect([listed, removals(calls), reported.map(e => (e as Error).message), root.button("Manage MacBook").disabled])
        .toEqual([listed, [], ["Couldn't check MacBook's access. Nothing was removed. Try again."], false]);
    });
  }
});

// #548 review P3: the fields that decide which shares a removal targets are typed at the
// confirmation: a wrongly typed one, on any share, is an unreadable listing, never another answer
// (removed: "false" read as removed, removed: 0 as not).
/** current's shares, one of them changed by change (on a copy). */
const changed = (id: string, change: (guest: Record<string, unknown> & { devices: Record<string, unknown>[] }) => void) =>
  current.guests.map(guest => { const copy = structuredClone({ devices: [], ...guest }) as Record<string, unknown> & { devices: Record<string, unknown>[] }; if (guest.guest_id === id) change(copy); return copy; });
test("Confirm when a field that decides the removal's shares is wrongly typed takes the listing as unreadable: says so, sends nothing", async () => {
  const cases: [string, unknown[]][] = [
    ["removed \"false\"", changed("nike-2", g => { g.devices[0]!.removed = "false"; })],
    ["removed 0", changed("nike-1", g => { g.devices[0]!.removed = 0; })],
    ["revoked \"false\"", changed("nike-2", g => { g.revoked = "false"; })],
    ["person 7, another share", changed("sam-1", g => { g.person = 7; })],
    ["fingerprint 1, another share", changed("sam-1", g => { g.fingerprint = 1; })],
    ["device fingerprint 5", changed("nike-1", g => { g.devices[1]!.fingerprint = 5; })],
  ];
  for (const [field, listed] of cases) {
    const listing: { guests: Guest[]; listed?: unknown } = { guests: [...current.guests] };
    await withPage(listing, async ({ root, body, calls, reported }) => {
      const dialog = await askRemoveMacBook(root, body);
      listing.listed = listed;
      click(dialog.button("Remove device"));
      await settle();
      expect([field, removals(calls), body.having("settings-guest-confirm"), reported.map(e => (e as Error).message), root.button("Manage MacBook").disabled])
        .toEqual([field, [], [], ["Couldn't check MacBook's access. Nothing was removed. Try again."], false]);
    });
  }
});

test("Confirm when optional fields are absent (or null) still reads the listing: the device goes from its shares", async () => {
  const listed = current.guests.map(guest => {
    const { revoked: _revoked, ...rest } = guest;
    return guest.guest_id === "sam-1" ? { ...rest, person: null, fingerprint: null, devices: null }
      : { ...rest, devices: guest.devices!.map(({ removed: _removed, ...device }) => device) };
  });
  const listing: { guests: Guest[]; listed?: unknown } = { guests: [...current.guests] };
  await withPage(listing, async ({ root, body, calls, reported }) => {
    const dialog = await askRemoveMacBook(root, body);
    listing.listed = listed;
    click(dialog.button("Remove device"));
    await settle();
    expect([removals(calls), reported]).toEqual([["nike-1", "nike-2"], []]);
  });
});

test("decodeGuestList, the one decoder at the confirmation, takes a list of shares typed as targeting reads them, and nothing else", () => {
  const share = { guest_id: "g", revoked: false, person: "p", fingerprint: "f", devices: [{ fingerprint: "d", removed: false }] };
  const read = (listing: unknown) => decodeGuestList(typeof listing === "string" ? listing : JSON.stringify(listing));
  expect([read({ guests: [share] }), read({ guests: [{ guest_id: "g" }] }), read({ guests: [{ guest_id: "g", devices: [{ fingerprint: "d" }] }] }), read({ guests: [] })])
    .toEqual([[share], [{ guest_id: "g" }], [{ guest_id: "g", devices: [{ fingerprint: "d" }] }], []]);
  const refused = ["not json", "null", "[]", { guests: null }, { guests: {} }, { guests: [1] }, { guests: [{ name: "g" }] }, { guests: [{ ...share, guest_id: 1 }] },
    { guests: [{ ...share, revoked: 0 }] }, { guests: [{ ...share, person: false }] }, { guests: [{ ...share, fingerprint: [] }] }, { guests: [{ ...share, devices: {} }] },
    { guests: [{ ...share, devices: [null] }] }, { guests: [{ ...share, devices: [{ removed: false }] }] }, { guests: [{ ...share, devices: [{ fingerprint: "d", removed: "false" }] }] },
    { guests: [{ ...share, devices: [{ fingerprint: "d", removed: 0 }] }] }];
  expect(refused.map(read)).toEqual(refused.map(() => null));
});

test("Confirm when the device has since come to another share asks again with them all, and sends nothing until then", async () => {
  const listing = { guests: withMac(current.guests, { "nike-2": false }) };
  await withPage(listing, async ({ root, body, calls }) => {
    const dialog = await askRemoveMacBook(root, body);
    expect(dialog.textContent).toContain("Nike can no longer open enyo on MacBook.");
    listing.guests = [...current.guests]; // orgstudio's share now has the MacBook too
    click(dialog.button("Remove device"));
    await settle();
    expect(removals(calls)).toEqual([]);
    const again = body.having("settings-guest-confirm")[0]!;
    expect(again.textContent).toContain("Nike's MacBook now has access to: enyo, orgstudio.");
    click(again.button("Remove device"));
    await settle();
    expect(removals(calls)).toEqual(["nike-1", "nike-2"]);
  });
});

test("Confirm when the device has since left one of the shares asks again with the rest, and sends nothing until then", async () => {
  const listing = { guests: [...current.guests] };
  await withPage(listing, async ({ root, body, calls }) => {
    const dialog = await askRemoveMacBook(root, body);
    listing.guests = withMac(current.guests, { "nike-2": false });
    click(dialog.button("Remove device"));
    await settle();
    expect(removals(calls)).toEqual([]);
    const again = body.having("settings-guest-confirm")[0]!;
    expect(again.textContent).toContain("Nike's MacBook now has access to: enyo.");
    click(again.button("Remove device"));
    await settle();
    expect(removals(calls)).toEqual(["nike-1"]);
  });
});

test("Confirm when the device has no share left says so, sends nothing, and lists again (the device goes)", async () => {
  const listing = { guests: [...current.guests] };
  await withPage(listing, async ({ root, body, calls, reported }) => {
    const dialog = await askRemoveMacBook(root, body);
    listing.guests = withMac(current.guests, { "nike-1": false, "nike-2": false });
    click(dialog.button("Remove device"));
    await settle();
    expect([removals(calls), body.having("settings-guest-confirm"), reported.map(e => (e as Error).message)])
      .toEqual([[], [], ["Nike's MacBook no longer has access on hetzner. Nothing was removed."]]);
    expect(root.having("settings-group")[1]!.having("settings-row-label").map(e => e.textContent)).toEqual(["iPhone", "Chrome on macOS"]);
  });
});

test("Confirm whose Settings scope ends while the shares are read again sends nothing, nor asks again there", async () => {
  const hold = listingHold(), listing = { guests: [...current.guests] };
  await withPage(listing, async ({ card, root, body, calls }) => {
    const dialog = await askRemoveMacBook(root, body);
    hold.arm();
    click(dialog.button("Remove device"));
    await hold.started;
    card.setScope("tok2"); // Settings closed and opened again while Confirm reads the shares
    listing.guests = withMac(current.guests, { "nike-2": false });
    hold.release();
    await settle();
    expect([removals(calls), body.having("settings-guest-confirm")]).toEqual([[], []]);
  }, { settingsGuestList: (token, machine) => hold.answer(token, machine) });
});

// #537 review: a recheck that comes back changed asks again only on the page and confirmation it
// began from; otherwise it lets the page be.
test("a recheck that comes back changed after the page moved on asks nothing over it: another person's confirmation, another on Nike's page, Nike's page opened again", async () => {
  const ana: Guest = { ...nike("ana-1", "zeta", 500_000), name: "Ana", person: "acct-ana", last_seen_ms: now - 60_000, fingerprint: "SHA256:ana", device: "iPad", devices: [] };
  const openRow = (root: FakeElement, name: string) => click(root.having("settings-guest-open").find(row => row.getAttribute("aria-label")!.startsWith(name + ","))!);
  const moves: [string, (root: FakeElement) => void, string[]][] = [
    ["Back, then Ana's Remove zeta", root => { click(root.button("Back to Shared")); openRow(root, "Ana"); click(root.button("Remove zeta from Ana")); }, ["Remove zeta?"]],
    ["Nike's Remove enyo", root => click(root.button("Remove enyo from Nike")), ["Remove enyo?"]],
    ["Back, then Nike's page again", root => { click(root.button("Back to Shared")); openRow(root, "Nike"); }, []],
  ];
  for (const [move, act, dialogs] of moves) {
    const hold = listingHold(), listing = { guests: [...current.guests, ana] };
    await withPage(listing, async ({ root, body, calls }) => {
      const dialog = await askRemoveMacBook(root, body);
      hold.arm();
      click(dialog.button("Remove device"));
      await hold.started;
      listing.guests = [...withMac(current.guests, { "nike-2": false }), ana];
      act(root);
      hold.release();
      await settle();
      expect([move, removals(calls), body.having("settings-guest-confirm").map(d => d.all().find(e => e.tagName === "h2")!.textContent)]).toEqual([move, [], dialogs]);
    }, { settingsGuestList: (token, machine) => hold.answer(token, machine) });
  }
});

test("a recheck that comes back changed after the person's page has gone asks nothing", async () => {
  const hold = listingHold(), listing = { guests: [...current.guests] };
  await withPage(listing, async ({ root, body, calls, titles }) => {
    const dialog = await askRemoveMacBook(root, body);
    hold.arm();
    click(dialog.button("Remove device"));
    await hold.started;
    // A refresh meanwhile (a Gram switch) finds no share of Nike's: the page goes back to the list.
    listing.guests = [sam]; switchGram(root);
    await settle();
    expect(titles.at(-1)).toBeNull();
    listing.guests = withMac(current.guests, { "nike-2": false });
    hold.release();
    await settle();
    expect([removals(calls), body.having("settings-guest-confirm")]).toEqual([[], []]);
  }, { settingsGuestList: (token, machine) => hold.answer(token, machine) });
});

// #541 review: the recheck is read-only, apart from the removals' lifecycle: superseded, it returns
// without listing again, so another person's page keeps its menu and no activity log is read; #545
// review: nor does it say anything there. Nike's device is free again afterwards.
test("a superseded recheck leaves the page as it is: Ana's device menu stays open, nothing is said or listed again", async () => {
  const ana: Guest = { ...nike("ana-1", "zeta", 500_000), name: "Ana", person: "acct-ana", last_seen_ms: now - 60_000, fingerprint: "SHA256:ana", device: "iPad", devices: [] };
  const answers: [string, (listing: { guests: Guest[]; error?: string }) => void][] = [
    ["changed", listing => { listing.guests = [...withMac(current.guests, { "nike-2": false }), ana]; }],
    ["none left", listing => { listing.guests = [...withMac(current.guests, { "nike-1": false, "nike-2": false }), ana]; }],
    ["unreadable", listing => { listing.error = "herdr: guest_store_unavailable: try again"; }],
  ];
  for (const [answer, change] of answers) {
    const hold = listingHold(), listing: { guests: Guest[]; error?: string } = { guests: [...current.guests, ana] };
    await withPage(listing, async ({ root, body, calls, reads, reported }) => {
      const dialog = await askRemoveMacBook(root, body);
      hold.arm();
      click(dialog.button("Remove device"));
      await hold.started;
      click(root.button("Back to Shared"));
      click(root.having("settings-guest-open").find(row => row.getAttribute("aria-label")!.startsWith("Ana,"))!);
      click(root.button("Manage iPad"));
      await settle();
      const before = reads.length;
      change(listing);
      hold.release();
      await settle();
      expect([answer, removals(calls), menus(body).length, reads.slice(before), reported]).toEqual([answer, [], 1, [], []]);
      click(root.button("Back to Shared"));
      click(root.having("settings-guest-open").find(row => row.getAttribute("aria-label")!.startsWith("Nike,"))!);
      expect([answer, root.button("Manage MacBook").disabled]).toEqual([answer, false]);
    }, { settingsGuestList: (token, machine) => hold.answer(token, machine) });
  }
});

// #545 review P2: two people on one device. Nike's removal of the MacBook holds Nike's MacBook only,
// from Confirm through the check and the removals; Ana's removal of the same device goes on apart.
test("removals of one device from two people both go through: each holds that person's device only, from Confirm to the end", async () => {
  const [mac] = nike("x", "y", 0).devices!;
  const ana: Guest = { ...nike("ana-1", "zeta", 500_000), name: "Ana", person: "acct-ana", last_seen_ms: now - 60_000, fingerprint: "SHA256:ana", device: "iPad", devices: [mac!] };
  const checks: PromiseWithResolvers<void>[] = [], checking = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const nikeRemoving = Promise.withResolvers<void>(), nikeRemoved = Promise.withResolvers<void>();
  let gated = false;
  await withPage({ guests: [...current.guests, ana] }, async ({ root, body, calls, reported }) => {
    gated = true;
    const dialog = await askRemoveMacBook(root, body);
    click(dialog.button("Remove device"));
    await checking[0]!.promise;
    expect(root.button("Manage MacBook").disabled).toBe(true); // Nike's, while its check is out
    click(root.button("Back to Shared"));
    click(root.having("settings-guest-open").find(row => row.getAttribute("aria-label")!.startsWith("Ana,"))!);
    expect(root.button("Manage MacBook").disabled).toBe(false); // Ana's: another person's
    click(root.button("Manage MacBook"));
    await choose(body, "Remove…");
    click(body.having("settings-guest-confirm")[0]!.button("Remove device"));
    await checking[1]!.promise;
    // Nike's check answers first, and Nike's removal is still out when Ana's check answers.
    checks[0]!.resolve(); await nikeRemoving.promise;
    checks[1]!.resolve(); await settle();
    nikeRemoved.resolve(); await settle();
    expect([[...removals(calls)].sort(), reported]).toEqual([["ana-1", "nike-1", "nike-2"], []]);
  }, {
    settingsGuestList: async () => {
      if (!gated) return;
      const gate = Promise.withResolvers<void>(); checks.push(gate); checking[checks.length - 1]?.resolve(); await gate.promise;
    },
    removeGuestDevice: async (...args) => { if (args[2] === "nike-1") { nikeRemoving.resolve(); await nikeRemoved.promise; } },
  });
});

test("a device menu already open when a refresh starts closes then, before the listing lands", async () => {
  const hold = listingHold();
  await withPage({ guests: [...current.guests] }, async ({ root, body }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Manage MacBook"));
    hold.arm(); switchGram(root);
    await hold.started;
    expect(menus(body)).toEqual([]);
    hold.release(); await settle();
  }, { settingsGuestMachine: (token, machine) => hold.answer(token, machine) });
});

test("a device on one of the person's shares only is removed from that share only", async () => {
  const guests = current.guests.map(g => g.guest_id === "nike-2" ? { ...g, devices: g.devices!.filter(d => d.fingerprint !== "SHA256:mac") } : g);
  await withPage({ guests }, async ({ root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Manage MacBook"));
    await choose(body, "Remove…");
    click(body.having("settings-guest-confirm")[0]!.button("Remove device"));
    await settle();
    expect(calls.map(c => [c.method, c.args[2]])).toEqual([["removeGuestDevice", "nike-1"]]);
  });
});

test("this page's device menu closes alone: another view's menu stays", async () => {
  await withPage(current, async ({ root, body }) => {
    const accountMenu = new FakeElement("div"); accountMenu.setAttribute("role", "menu"); body.append(accountMenu);
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Manage MacBook"));
    expect(menus(body)).toHaveLength(2);
    click(root.button("Back to Shared"));
    expect(menus(body)).toEqual([accountMenu]);
  });
});

test("a removed device's audit row names it by fingerprint; share activity isn't put on one device", async () => {
  const removedMac = current.guests.map(g => g.guest_id === "nike-1" ? { ...g, devices: g.devices!.map(d => d.fingerprint === "SHA256:mac" ? { ...d, removed: true } : d) } : g);
  const entries = [{ event: "device_removed", guest_id: "nike-1", name: "Nike", pane: "t-enyo", ts_ms: now - 60_000, fingerprint: "SHA256:mac" }];
  await withPage({ guests: removedMac, entries }, async ({ root }) => {
    expect(root.having("settings-guest-log-body").map(e => e.textContent)).toEqual(["MacBook"]);
    click(root.having("settings-guest-open")[0]!);
    expect(root.having("settings-guest-page-identity")[0]!.having("settings-guest-presence")[0]!.textContent).toBe("Active now");
    expect(rowText(root.having("settings-guest-device")[0]!)).toEqual(["iPhone", `added ${new Date(now - 800_000).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`]);
  });
});

test("a plain share's page has its one device and no device menu", async () => {
  await withPage(current, async ({ root }) => {
    click(root.having("settings-guest-open")[1]!);
    expect(root.having("settings-guest-device").map(rowText)).toEqual([["iPhone", "added " + new Date(sam.created_ms!).toLocaleDateString("en-GB", { day: "numeric", month: "short" })]]);
    expect(root.having("settings-guest-more")).toEqual([]);
  });
});

test("an older herdr's guests, which name no person, keep a row each with Revoke", async () => {
  const older = current.guests.map(({ person: _p, account_bound: _a, devices: _d, ...guest }) => guest);
  await withPage({ guests: older }, async ({ root, body, calls }) => {
    expect(root.having("settings-guest-open")).toEqual([]);
    expect(root.having("settings-guest-person").map(r => r.having("settings-row-label")[0]!.textContent)).toEqual(["Nike", "Nike", "sam"]);
    click(root.button("Revoke sam"));
    click(body.having("settings-guest-confirm")[0]!.button("Revoke"));
    await settle();
    expect(calls).toEqual([{ method: "revokeGuestAccess", args: ["tok", "", "sam-1", false] }]);
  });
});

test("a person's devices are the ones their shares admit now, by the host's rule: any removed entry takes the device off that share, the accepting one included", () => {
  // nike-1 lists the MacBook removed, then again not removed: herdr admits it no longer (a removed
  // entry wins, whatever its place), so the page doesn't show it either.
  const [mac, web] = nike("x", "y", 0).devices!;
  const removed: Guest = { ...nike("nike-1", "enyo", 800_000), devices: [{ ...mac!, removed: true }, mac!, web!, { fingerprint: "SHA256:phone", device: "iPhone", added_ms: 0, removed: true }] };
  const { people, ungrouped } = sharePeople([removed, { ...nike("nike-2", "orgstudio", 700_000), devices: [] }, { ...sam, revoked: true }]);
  expect(ungrouped).toEqual([]);
  expect(people.map(p => [p.id, p.name, p.accountBound, p.devices.map(d => d.name)])).toEqual([
    ["acct-nike", "Nike", true, ["iPhone", "Chrome on macOS"]],
  ]);
});

// #541 review: admission is resolved once per share, not once per device per share.
test("a share's devices are read a bounded number of times each, however many it lists", () => {
  for (const n of [32, 64, 128]) {
    let reads = 0;
    // Every other device is listed removed further on; the rest stay.
    const list: NonNullable<Guest["devices"]> = Array.from({ length: n }, (_, i) => i % 2 === 0
      ? { fingerprint: `SHA256:d${i}`, device: `Device ${i}`, added_ms: i, removed: false }
      : { fingerprint: `SHA256:d${i - 1}`, removed: true });
    const devices = new Proxy(list, { get: (target, key, receiver) => { if (typeof key === "string" && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver); } });
    const { people } = sharePeople([{ ...nike("nike-1", "enyo", 800_000), devices }]);
    expect([n, people[0]!.devices.map(d => d.name), reads <= 3 * n]).toEqual([n, ["iPhone"], true]);
  }
});

const box: MCPConnectionMachine = { host_id: "h1", machine_label: "hetzner", grant_id: "g1", agent_count: 1 };
const link = (id: string, name: string, extra: Partial<SharedLink> = {}): SharedLink => ({ id, name, open: false, known: true, agents: ["enyo"], machines: [box], createdMs: now - 60_000, ...extra });
const expires = new Date(2099, 2, 5, 12).getTime();
const invite = (id: string, name: string) => ({ invite_id: id, name, grant: { terminal_id: "t-enyo", agent_name: "enyo" }, created_ms: now - 60_000, expires_ms: expires });

test("one row per name: chat and AI apps together, an unopened link once for its two parts", async () => {
  const guests = [nike("nike-1", "enyo", 800_000)];
  const links = [link("c1", "Nike", { clientName: "Claude" }), link("l1", "zoe", { open: true, guestInviteId: "i1", expiresMs: expires })];
  await withPage({ guests, invites: [invite("i1", "zoe")], links }, async ({ root, calls }) => {
    expect(root.having("settings-row-lines").map(lines => lines.children.map(c => c.textContent))).toEqual([
      ["Nike", "enyo on hetzner", "Chat · AI app (Claude)", "active now"],
      ["zoe", "enyo on hetzner", "Link not opened yet, expires 5 Mar"],
    ]);
    click(root.button("Cancel link for zoe"));
    await settle();
    expect(calls).toEqual([{ method: "stopSharedLink", args: ["l1", [box]] }, { method: "revokeGuestAccess", args: ["tok", "", "i1", true] }]);
  });
});

// #1799 review: links that arrived before the chats showed Cancel link, which then ended only the AI app part.
test("nothing shows, or can be ended, before the chats are known too", async () => {
  const gate = Promise.withResolvers<void>();
  await withPage({ guests: [], invites: [invite("i1", "zoe")], links: [link("l1", "zoe", { open: true, guestInviteId: "i1", expiresMs: expires })] }, async ({ root, calls }) => {
    expect(root.textContent).toContain("Loading…");
    expect(root.textContent).not.toContain("zoe");
    gate.resolve();
    await settle();
    expect(root.textContent).toContain("Link not opened yet, expires 5 Mar");
    click(root.button("Cancel link for zoe"));
    await settle();
    expect(calls.map(c => c.method)).toEqual(["stopSharedLink", "revokeGuestAccess"]);
  }, { settingsGuestMachine: () => gate.promise });
});

test("with a machine that didn't answer, a link and Stop sharing say what couldn't be checked", async () => {
  const links = [link("l1", "zoe", { open: true, guestInviteId: "i1", expiresMs: expires }), link("c1", "Nike", { clientName: "Claude", guestInviteId: "i2" })];
  await withPage({ guests: [], error: "box is offline", links }, async ({ root, body }) => {
    expect(root.textContent).toContain("Link not opened in an AI app yet, expires 5 Mar. Its chat part couldn't be checked");
    click(root.having("settings-guest-open")[0]!);
    expect(root.textContent).toContain("hetzner: box is offline");
    click(root.button("Stop sharing"));
    expect(body.having("settings-guest-confirm")[0]!.textContent).toContain("Couldn't check hetzner: box is offline. Anything shared there that isn't listed here stays shared.");
  });
});

test("an AI app shared under an account not signed in here is listed and ended, and its use isn't made up", async () => {
  const links = [link("c1", "Nike", { recorded: true, guestInviteId: "used" })];
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], links }, async ({ root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    expect(root.textContent).toContain("Sign in to the HerdrUp account you shared it with to see if it is used.");
    expect(root.textContent).not.toContain("not used yet");
    click(root.button("Stop sharing"));
    click(body.having("settings-guest-confirm")[0]!.button("Stop sharing"));
    await settle(); await settle();
    expect(calls.map(c => c.method)).toEqual(["stopSharedLink", "revokeGuestPerson"]);
  });
});

// #1799 second review: after the first load the two lists were replaced one at a time.
test("a refresh shows the chats and the links of a new share together, whichever arrives first", async () => {
  for (const first of ["chats", "links"]) {
    const gates = { chats: Promise.withResolvers<void>(), links: Promise.withResolvers<void>() };
    let asked = false;
    const listing = { guests: [] as Guest[], invites: [] as unknown[], links: [] as SharedLink[] };
    await withPage(listing, async ({ root, calls }) => {
      expect(root.textContent).toContain("Nobody has access");
      asked = true;
      listing.invites.push(invite("i1", "zoe")); listing.links.push(link("l1", "zoe", { open: true, guestInviteId: "i1", expiresMs: expires }));
      click(root.button("Refresh"));
      const second = first === "chats" ? "links" : "chats";
      gates[first as "chats" | "links"].resolve(); await settle();
      expect(root.textContent).not.toContain("zoe");
      gates[second].resolve(); await settle();
      click(root.button("Cancel link for zoe")); await settle();
      expect(calls.map(c => c.method)).toEqual(["stopSharedLink", "revokeGuestAccess"]);
    }, { settingsGuestMachine: async () => { if (asked) await gates.chats.promise; }, sharedLinks: async () => { if (asked) await gates.links.promise; } });
  }
});

test("while a machine just added hasn't answered, nothing can be stopped or cancelled, not even from a dialog already open", async () => {
  const gate = Promise.withResolvers<void>();
  const links = [link("c1", "Nike", { clientName: "Claude" }), link("l1", "zoe", { open: true, guestInviteId: "on-pi", expiresMs: expires })];
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], links }, async ({ card, root, body, calls, reported }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Stop sharing"));
    card.setMachines("hetzner", [], [{ alias: "pi", label: "pi" } as never], "");
    click(body.having("settings-guest-confirm")[0]!.button("Stop sharing")); await settle();
    expect(calls).toEqual([]);
    expect((reported[0] as Error).message).toContain("Nothing was stopped");
    expect(root.button("Stop sharing").disabled).toBe(true);
    card.back();
    expect(root.button("Cancel link for zoe").disabled).toBe(true);
    expect(root.textContent).toContain("Its chat part couldn't be checked");
    gate.resolve(); await settle();
    expect(root.button("Cancel link for zoe").disabled).toBe(false);
    expect(root.textContent).not.toContain("couldn't be checked");
  }, { settingsGuestMachine: async (_token, alias) => { if (alias === "pi") await gate.promise; } });
});

// #1799 third review.
test("a share that appears while the Stop sharing dialog is open is listed and asked about first", async () => {
  await withPage({ guests: [], links: [link("c1", "Nike", { clientName: "Claude" })], onPi: [nike("nike-2", "beta", 800_000)] }, async ({ card, root, body, calls, reported }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Stop sharing"));
    card.setMachines("hetzner", [], [{ alias: "pi", label: "pi" } as never], ""); await settle();
    click(body.having("settings-guest-confirm")[0]!.button("Stop sharing")); await settle();
    expect(calls).toEqual([]);
    const again = body.having("settings-guest-confirm")[0]!;
    expect(again.textContent).toContain("This list just changed.");
    expect(again.textContent).toContain("beta on pi");
    click(again.button("Stop sharing")); await settle();
    expect(calls.map(c => c.method)).toEqual(["stopSharedLink", "revokeGuestPerson"]);
    expect(reported).toEqual([]);
  });
});

test("until the machine list has loaded nothing can be ended, and a list that failed to load is named", async () => {
  await withPage({ guests: [], links: [link("l1", "zoe", { open: true, guestInviteId: "on-pi", expiresMs: expires })] }, async ({ card, root }) => {
    card.setMachines("hetzner", [], [], null);
    expect(root.button("Cancel link for zoe").disabled).toBe(true);
    expect(root.textContent).toContain("Its chat part couldn't be checked");
    card.setMachines("hetzner", [], [], "no answer");
    expect(root.button("Cancel link for zoe").disabled).toBe(false);
    expect(root.textContent).toContain("other machines: no answer");
    expect(root.textContent).toContain("Its chat part couldn't be checked");
  });
});

test("signed out, the page and Stop sharing say that AI apps of another computer are not shown", async () => {
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], signedOut: true }, async ({ root, body }) => {
    const missing = "Sign in to HerdrUp to see AI apps shared from another computer.";
    expect(root.textContent).toContain(missing);
    click(root.having("settings-guest-open")[0]!);
    expect(root.textContent).toContain(missing);
    click(root.button("Stop sharing"));
    expect(body.having("settings-guest-confirm")[0]!.textContent).toContain(missing + " Any that aren't listed here keep their access.");
  });
  await withPage({ guests: [], signedOut: true }, async ({ root }) => { expect(root.textContent).not.toContain("Sign in to HerdrUp"); });
});

test("Cancel link on a link shared under an account not signed in here ends its AI app part too", async () => {
  const links = [link("l1", "zoe", { recorded: true, guestInviteId: "i1" })];
  await withPage({ guests: [], invites: [invite("i1", "zoe")], links }, async ({ root, calls }) => {
    expect(root.having("settings-guest-open")).toEqual([]);
    expect(root.textContent).toContain("Link not opened in the browser yet, expires 5 Mar. Sign in to the HerdrUp account you shared it with to see if an AI app uses it");
    click(root.button("Cancel link for zoe")); await settle();
    expect(calls.map(c => [c.method, c.args.at(c.method === "stopSharedLink" ? 0 : 2)])).toEqual([["stopSharedLink", "l1"], ["revokeGuestAccess", "i1"]]);
  });
});

test("Cancel link says which part of the link it could not look for", async () => {
  await withPage({ guests: [], invites: [invite("i1", "zoe")] }, async ({ root, calls, reported }) => {
    click(root.button("Cancel link for zoe")); await settle();
    expect(calls.map(c => c.method)).toEqual(["revokeGuestAccess"]);
    expect(reported.map(e => (e as Error).message)).toEqual(["Couldn't stop its AI app part, if it has one: gateway down"]);
  }, { sharedLinks: async () => { throw new Error("gateway down"); } });
  await withPage({ guests: [], error: "box is offline", links: [link("l1", "zoe", { open: true, guestInviteId: "i1", expiresMs: expires })] }, async ({ root, calls, reported }) => {
    click(root.button("Cancel link for zoe")); await settle();
    expect(calls.map(c => c.method)).toEqual(["stopSharedLink"]);
    expect(reported.map(e => (e as Error).message)).toEqual(["Couldn't stop its chat part, if it is still open: hetzner: box is offline"]);
  });
});

test("an AI app connected elsewhere shows only under a name something is shared with", async () => {
  const links = [link("own", "My laptop", { known: false }), link("far", "Nike", { known: false, clientName: "ChatGPT", agents: [] })];
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], links }, async ({ root }) => {
    expect(root.textContent).not.toContain("My laptop");
    click(root.having("settings-guest-open")[0]!);
    expect(root.textContent).toContain("AI app (ChatGPT)1 agent on hetzner");
  });
});

test("a link used in one way only says which way is left", async () => {
  const links = [link("l1", "Nike", { open: true, guestInviteId: "used", expiresMs: expires }), link("c2", "zoe", { clientName: "Orca", guestInviteId: "i2" })];
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], invites: [invite("i2", "zoe")], links }, async ({ root }) => {
    expect(root.textContent).toContain("Link not opened in an AI app yet, expires 5 Mar");
    expect(root.textContent).toContain("Link not opened in the browser yet, expires 5 Mar");
  });
});

test("Stop sharing lists every entry, ends each one even when one fails, and says which failed", async () => {
  const links = [link("c1", "Nike", { clientName: "Claude" }), link("l1", "Nike", { open: true, guestInviteId: "i1", expiresMs: expires })];
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], invites: [invite("i1", "Nike")], links }, async ({ root, body, calls, reported }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Stop sharing"));
    const dialog = body.having("settings-guest-confirm")[0]!;
    expect(dialog.having("settings-row-label").map(e => e.textContent)).toEqual(["Chat", "AI app (Claude)", "Link not opened yet, expires 5 Mar"]);
    expect(calls).toEqual([]);
    click(dialog.button("Stop sharing"));
    await settle(); await settle();
    expect(calls.map(c => [c.method, c.args.at(c.method === "stopSharedLink" ? 0 : 2)])).toEqual([["stopSharedLink", "l1"], ["revokeGuestAccess", "i1"], ["stopSharedLink", "c1"], ["revokeGuestPerson", "acct-nike"]]);
    expect(reported.map(e => (e as Error).message)).toEqual(["Couldn't stop AI app (Claude): box is offline"]);
    expect(root.button("Remove AI app (Claude) from Nike").disabled).toBe(false);
  }, { stopSharedLink: async id => { if (id === "c1") throw new Error("box is offline"); } });
});

test("a link opened since the page was read ends with the chat it became, by Cancel link and by Stop sharing", async () => {
  const unused = invite("i1", "zoe"), opened = { ...unused, used_by: "zoe-1" };
  const ended = [{ method: "revokeGuestAccess", args: ["tok", "", "zoe-1", false] }, { method: "revokeGuestAccess", args: ["tok", "", "i1", true] }];
  await withPage({ guests: [], invites: [unused], listedInvites: [opened] }, async ({ root, calls }) => {
    click(root.button("Cancel link for zoe"));
    await settle();
    expect(calls).toEqual(ended);
  });
  const links = [link("c1", "zoe", { clientName: "Orca", guestInviteId: "i1" })];
  await withPage({ guests: [], invites: [unused], listedInvites: [opened], links }, async ({ root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Stop sharing"));
    click(body.having("settings-guest-confirm")[0]!.button("Stop sharing"));
    await settle(); await settle();
    expect(calls).toEqual([...ended, { method: "stopSharedLink", args: ["c1", [box]] }]);
  });
});

test("when who opened a link can't be checked, the link is reported as not stopped", async () => {
  await withPage({ guests: [], invites: [invite("i1", "zoe")] }, async ({ root, calls, reported }) => {
    click(root.button("Cancel link for zoe"));
    await settle();
    expect(calls).toEqual([]);
    expect(reported.map(e => (e as Error).message)).toEqual(["Couldn't stop the chat link: box is offline"]);
  }, { settingsGuestList: async () => { throw new Error("box is offline"); } });
});

test("an app only its name ties to a person is stopped only when ticked; a known share has no tick", async () => {
  const links = [link("c1", "Nike", { clientName: "Claude" }), link("own", "Nike", { known: false, clientName: "Orca" })];
  for (const tick of [false, true]) await withPage({ guests: [nike("nike-1", "enyo", 800_000)], links }, async ({ root, body, calls }) => {
    click(root.having("settings-guest-open")[0]!);
    click(root.button("Stop sharing"));
    const dialog = body.having("settings-guest-confirm")[0]!, boxes = dialog.all().filter(e => e.tagName.toLowerCase() === "input");
    expect(boxes.map(box => [box.type, box.checked, box.parent!.textContent.includes("AI app (Orca)")])).toEqual([["checkbox", false, true]]);
    if (tick) { boxes[0]!.checked = true; boxes[0]!.onchange!(); }
    click(dialog.button("Stop sharing"));
    await settle(); await settle();
    expect(calls.map(c => [c.method, c.args.at(c.method === "stopSharedLink" ? 0 : 2)])).toEqual([["stopSharedLink", "c1"], ...(tick ? [["stopSharedLink", "own"]] : []), ["revokeGuestPerson", "acct-nike"]]);
  });
});

test("until the AI app parts are known nothing can be stopped or cancelled halfway; a failed load says so", async () => {
  const gate = Promise.withResolvers<void>();
  await withPage({ guests: [nike("nike-1", "enyo", 800_000)], invites: [invite("i1", "zoe")] }, async ({ root }) => {
    expect(root.button("Cancel link for zoe").disabled).toBe(true);
    click(root.having("settings-guest-open")[0]!);
    expect(root.button("Stop sharing").disabled).toBe(true);
    gate.reject(new Error("gateway down"));
    await settle();
    expect(root.button("Stop sharing").disabled).toBe(false);
    expect(root.textContent).toContain("Couldn't load who uses AI apps: gateway down");
  }, { sharedLinks: () => gate.promise });
});
