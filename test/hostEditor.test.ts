// The host editor's rules (hostEditor.ts), and the Add host dialog run through the host screen
// (hosts.ts initHosts) on test/fakeDom.ts, its form validated as a browser does (a disabled
// control is left out; a hidden one is not).
import { afterEach, describe, expect, test } from "bun:test";
import { hostEditorView, keyPathOf, latestProfile, moreSummary, parsePort, patchOf, signInOf } from "../src/hostEditor";
import { initHosts } from "../src/hosts";
import { openModal } from "../src/overlay";
import { FakeDocument, type FakeElement } from "./fakeDom";

describe("host editor view", () => {
  test("adding with the switch on connects: Save & Connect, password field only for password sign-in", () => {
    expect(hostEditorView({ editing: false, signIn: "key", connect: true })).toEqual({ passwordField: false, connectSwitch: true, submit: "Save & Connect", connects: true });
    expect(hostEditorView({ editing: false, signIn: "password", connect: true }).passwordField).toBe(true);
  });

  test("adding with the switch off only saves, and asks no password", () => {
    expect(hostEditorView({ editing: false, signIn: "password", connect: false })).toEqual({ passwordField: false, connectSwitch: true, submit: "Save", connects: false });
  });

  test("an edit saves without connecting and offers no switch, whatever the switch holds", () => {
    expect(hostEditorView({ editing: true, signIn: "password", connect: true })).toEqual({ passwordField: false, connectSwitch: false, submit: "Save", connects: false });
  });

  test("a saved or prefilled host without a key file signs in with a password; a blank Add uses its platform default", () => {
    expect(signInOf({ keyPath: "" })).toBe("password");
    expect(signInOf({ keyPath: "  " })).toBe("password");
    expect(signInOf({ keyPath: "~/.ssh/id" })).toBe("key");
    expect(signInOf(undefined)).toBe("key");
    expect(signInOf(undefined, "password")).toBe("password");
  });

  test("the port is a whole number from 1 to 65535; only an empty field means 22", () => {
    expect(parsePort("")).toBe(22);
    expect(parsePort("  ")).toBe(22);
    expect(parsePort("2222")).toBe(2222);
    expect(parsePort(" 1 ")).toBe(1);
    expect(parsePort("65535")).toBe(65535);
    // Leading zeros don't change the number, and surrounding spaces are trimmed (the one rule).
    expect(parsePort("002222")).toBe(2222);
    expect(parsePort("00022")).toBe(22);
    expect(parsePort(" 2222")).toBe(2222);
    for (const bad of ["0", "70000", "65536", "123456", "-1", "22.5", "2e3", "abc", "0x16", "22 22"]) expect(parsePort(bad)).toBeNull();
  });

  test("the key path is the trimmed value the save writes; whitespace alone is none", () => {
    expect(keyPathOf("key", "  ~/.ssh/id  ")).toBe("~/.ssh/id");
    expect(keyPathOf("key", "   ")).toBe("");
    expect(keyPathOf("password", "~/.ssh/id")).toBe("");
  });

  test("More options reads back only what differs from the defaults, from the parsed port", () => {
    expect(moreSummary(22, "")).toBe("");
    expect(moreSummary(22, " ")).toBe("");
    expect(moreSummary(2222, "")).toBe("port 2222");
    expect(moreSummary(22, "work")).toBe("session work");
    expect(moreSummary(2222, " work ")).toBe("port 2222 · session work");
    expect(moreSummary(parsePort(" 2222"), "")).toBe("port 2222");
    expect(moreSummary(parsePort("00022"), "")).toBe("");
    expect(moreSummary(parsePort("0"), "")).toBe("");
  });

});

describe("the Add host dialog on the host screen", () => {
  const G = globalThis as Record<string, unknown>;
  const saved = { document: G.document, mygo: G.mygo, ResizeObserver: G.ResizeObserver, window: G.window, HTMLInputElement: G.HTMLInputElement, innerWidth: G.innerWidth, innerHeight: G.innerHeight };
  afterEach(() => { Object.assign(G, saved); });
  const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

  /** The host screen on a fake document and bridge; `answers` by Desk method. */
  async function screen(answers: Record<string, unknown>) {
    const doc = new FakeDocument();
    // The rows clone their glyphs (hosts.ts glyphs): an element's copy is one of its tag and class.
    const create = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => Object.assign(create(tag), { cloneNode(this: FakeElement) { const copy = create(tag); copy.className = this.className; return copy; } });
    const calls: unknown[][] = [];
    Object.assign(G, {
      document: doc, window: doc.defaultView, ResizeObserver: class { observe() {} }, innerWidth: 800, innerHeight: 600,
      HTMLInputElement: { [Symbol.hasInstance]: (n: unknown) => (n as FakeElement)?.tagName === "input" },
      // An answer that is a function is called per request (each its own reply).
      mygo: {
        callWith(method: string, args: unknown[]) { return this.call(method, ...args); }, on: () => () => {}, call: async (method: string, ...args: unknown[]) => {
        calls.push([method, ...args]); const a = answers[method]; return typeof a === "function" ? a(...args) : a;
      } },
    });
    const container = doc.createElement("div"); doc.body.append(container);
    // index.html's #connect-form, its inputs made from the markup with their attributes, and run
    // as a browser runs them: typing stops at a maxlength, and a submit is refused by an enabled
    // control that is required and empty, misses its pattern, isn't a number in a number field, or
    // carries a custom error, hidden or not.
    const markup = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const formMarkup = /<form id="connect-form">([\s\S]*?)<\/form>/.exec(markup)![1]!;
    const form = doc.createElement("form"); form.id = "connect-form";
    const errors = new Map<FakeElement, string>();
    type Input = FakeElement & { required: boolean; pattern: string };
    const controls = [...formMarkup.matchAll(/<input([^>]*)>/g)].map(([, attrs]) => {
      const input = doc.createElement("input") as Input;
      // An attribute as HTML spells it: bare, or its value double-, single- or unquoted ([1]).
      const attr = (name: string) => {
        const m = new RegExp(`\\s${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>/]+)))?(?=[\\s/>]|$)`, "i").exec(attrs!);
        return m && [m[0], m[1] ?? m[2] ?? m[3]] as const;
      };
      Object.assign(input, {
        name: attr("name")![1], type: attr("type")?.[1] ?? "text", value: attr("value")?.[1] ?? "",
        required: attr("required") !== null, pattern: attr("pattern")?.[1] ?? "", maxLength: Number(attr("maxlength")?.[1] ?? -1),
        setCustomValidity: (m: string) => errors.set(input, m),
      });
      return input;
    });
    form.append(...controls);
    const inputs = () => form.all().filter(n => n.tagName === "input" && !n.disabled) as Input[];
    const valid = (n: Input) => !errors.get(n) && !(n.required && !n.value) && !(n.value && n.pattern && !new RegExp(`^(?:${n.pattern})$`).test(n.value))
      && !(n.type === "number" && n.value && !Number.isFinite(Number(n.value)));
    Object.assign(form, {
      elements: { namedItem: (name: string) => form.all().find(n => n.tagName === "input" && n.name === name) ?? null },
      reportValidity: () => inputs().every(valid),
    });
    const hostsHandle = initHosts(container as unknown as HTMLElement, form as unknown as HTMLFormElement, () => {}, async () => doc.createElement("span") as unknown as HTMLElement, () => {}, () => {});
    await settle();
    const field = (name: string) => (form as unknown as HTMLFormElement).elements.namedItem(name) as unknown as FakeElement;
    /** Select all, then type key by key: each key an input event, none past the field's maxlength. */
    const type = (name: string, value: string) => {
      const input = field(name); input.value = ""; input.dispatchEvent(new Event("input"));
      for (const key of value) {
        if (input.maxLength >= 0 && input.value.length >= input.maxLength) continue;
        input.value += key; input.dispatchEvent(new Event("input"));
      }
    };
    // A submit button's activation, as a browser's: its form (the form attribute) is checked, and
    // submitted only when valid. The dialog's buttons are put in the document as it opens.
    const activated = new WeakSet<FakeElement>();
    const button = (text: string) => {
      const b = doc.body.all().find(n => n.tagName === "button" && n.text() === text && n.shown())!;
      if (b.type === "submit" && b.getAttribute("form") === form.id && !activated.has(b)) {
        activated.add(b);
        b.addEventListener("click", () => { if ((form as unknown as HTMLFormElement).reportValidity()) form.dispatchEvent(new Event("submit")); });
      }
      return b;
    };
    const submit = async () => { form.dispatchEvent(new Event("submit")); await settle(); };
    const sent = () => calls.filter(c => ["Desk.Connect", "Desk.SaveMachine", "Desk.EditMachine", "Desk.EditPairedMachine", "Desk.SelectMachine", "Desk.ConnectDemo"].includes(c[0] as string));
    return { doc, container, field, type, button, submit, sent, hostsHandle };
  }

  /** Add host with nickname, user and host filled. */
  async function adding(answers: Record<string, unknown> = {}) {
    const s = await screen({ "Desk.Machines": [], "Desk.AccountProviders": [], ...answers });
    s.button("Add host").click();
    s.type("nickname", "box"); s.type("user", "u"); s.type("host", "h");
    return s;
  }

  // A browser's own rule on the port field (maxlength, pattern, type=number), or a length cap
  // in the page's code, would cut or refuse what parsePort reads: typed in and saved with the
  // dialog's own button, the whole port goes through.
  test("a typed port with leading zeros saves as its number from the dialog's button", async () => {
    const s = await adding();
    s.type("keyPath", "~/.ssh/id"); s.type("port", "002222");
    s.button("Save & Connect").click(); await settle();
    expect(s.sent()).toEqual([["Desk.Connect", { nickname: "box", host: "h", port: 2222, user: "u", keyPath: "~/.ssh/id", session: "" }, ""]]);
  });

  test("a typed six-digit port is refused whole from the dialog's button, not cut to five", async () => {
    const s = await adding();
    s.type("keyPath", "~/.ssh/id"); s.type("port", "123456");
    expect(s.field("port").value).toBe("123456");
    s.button("Save & Connect").click(); await settle();
    expect(s.sent()).toEqual([]);
    expect(s.doc.body.text()).toContain("Use 1 to 65535.");
  });

  test("a padded port reads back and saves as the same number", async () => {
    const s = await adding();
    s.type("keyPath", "~/.ssh/id"); s.type("port", " 2222");
    expect(s.doc.body.all().find(n => n.className === "host-editor-more-end")!.textContent).toBe("port 2222");
    await s.submit();
    expect(s.sent()).toEqual([["Desk.Connect", { nickname: "box", host: "h", port: 2222, user: "u", keyPath: "~/.ssh/id", session: "" }, ""]]);
  });

  test("a refused key path doesn't block a Password submit after switching", async () => {
    const s = await adding();
    s.type("keyPath", "   ");
    await s.submit();
    expect(s.sent()).toEqual([]);
    s.button("Password").click();
    s.type("password", "secret");
    await s.submit();
    expect(s.sent()).toEqual([["Desk.Connect", { nickname: "box", host: "h", port: 22, user: "u", keyPath: "", session: "" }, "secret"]]);
  });

  test("Pair this device on an account password machine opens Add host prefilled, on Password", async () => {
    const s = await screen({
      "Desk.Machines": [], "Desk.AccountState": { signedIn: true, persistent: true, displayHint: "nike@example.com" }, "Desk.AccountProviders": [],
      "Desk.SyncedMachines": [{ id: "s1", nickname: "lab", host: "lab.example", port: 2200, user: "ops", key: false }], "Desk.PairRequestOffered": false,
    });
    s.button("Pair this device").click();
    await settle();
    expect([s.field("nickname").value, s.field("user").value, s.field("host").value, s.field("port").value]).toEqual(["lab", "ops", "lab.example", "2200"]);
    expect(s.button("Password").getAttribute("aria-checked")).toBe("true");
    s.type("password", "secret");
    await s.submit();
    expect(s.sent()).toEqual([["Desk.Connect", { nickname: "lab", host: "lab.example", port: 2200, user: "ops", keyPath: "", session: "" }, "secret"]]);
  });

  test("Pair this device twice before the checks answer opens one Add host, its draft kept, and Cancel leaves no dialog", async () => {
    const replies: ((offered: boolean) => void)[] = [];
    const s = await screen({
      "Desk.Machines": [], "Desk.AccountState": { signedIn: true, persistent: true, displayHint: "nike@example.com" }, "Desk.AccountProviders": [],
      "Desk.SyncedMachines": [{ id: "s1", nickname: "lab", host: "lab.example", port: 2200, user: "ops", key: false }],
      "Desk.PairRequestOffered": () => { const { promise, resolve } = Promise.withResolvers<boolean>(); replies.push(resolve); return promise; },
    });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    s.button("Pair this device").click();
    s.button("Pair this device").click();
    await settle();
    expect(replies).toHaveLength(2);
    replies[0]!(false); await settle();
    replies[1]!(false); await settle();
    expect(open()).toHaveLength(1);
    s.type("password", "secret");
    s.button("Pair this device").click(); await settle();
    replies[2]!(false); await settle();
    expect(open()).toHaveLength(1);
    expect([s.field("nickname").value, s.field("host").value, s.field("password").value]).toEqual(["lab", "lab.example", "secret"]);
    expect(open()[0]!.contains(s.button("Cancel"))).toBe(true);
    s.button("Cancel").click(); await settle();
    expect(s.doc.body.all().filter(n => n.tagName === "dialog")).toEqual([]);
  });

  /** A click on the dialog's scrim: pressed and released outside its box. */
  const scrim = (dialog: FakeElement) => {
    for (const type of ["pointerdown", "click"]) dialog.dispatchEvent(Object.assign(new Event(type), { clientX: -5, clientY: -5 }));
  };
  /** A Desk method answered later, per request, by the returned replies. */
  const deferred = () => {
    const replies: PromiseWithResolvers<unknown>[] = [];
    return { replies, answer: () => { const r = Promise.withResolvers(); replies.push(r); return r.promise; } };
  };

  test("a pending save keeps its editor on a scrim click, and once closed its reply leaves the next draft alone", async () => {
    const { replies, answer } = deferred();
    const s = await adding({ "Desk.SharedConnections": [], "Desk.Connect": answer });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    s.type("keyPath", "~/.ssh/id");
    s.button("Save & Connect").click(); await settle();
    expect(replies).toHaveLength(1);
    const first = open()[0]!;
    scrim(first); await settle();
    expect(open()).toEqual([first]);
    expect(s.button("Save & Connect").disabled).toBe(true);
    // Closed explicitly, then a new draft.
    s.doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Close" && first.contains(n))!.click(); await settle();
    expect(open()).toEqual([]);
    s.button("Add host").click(); await settle();
    const second = open()[0]!;
    expect(second).not.toBe(first);
    expect(s.button("Save & Connect").disabled).toBe(false);
    s.type("nickname", "second");
    replies[0]!.resolve(undefined); await settle();
    expect(open()).toEqual([second]);
    expect(s.field("nickname").value).toBe("second");
    expect(s.button("Save & Connect").disabled).toBe(false);
  });

  test("a failed save shows its error only on its own editor while that is open", async () => {
    const { replies, answer } = deferred();
    const s = await adding({ "Desk.SharedConnections": [], "Desk.Connect": answer });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    const shownError = () => s.doc.body.all().find(n => n.className === "form-field-error" && n.shown() && n.text() === "refused");
    s.type("keyPath", "~/.ssh/id");
    s.button("Save & Connect").click(); await settle();
    open()[0]!.close(); await settle();
    s.button("Add host").click(); await settle();
    const second = open()[0]!;
    replies[0]!.reject(new Error("refused")); await settle();
    expect(open()).toEqual([second]);
    expect(shownError()).toBeUndefined();
    expect(s.button("Save & Connect").disabled).toBe(false);
    // The second editor's own failed save shows there.
    s.type("nickname", "box"); s.type("user", "u"); s.type("host", "h"); s.type("keyPath", "~/.ssh/id");
    s.button("Save & Connect").click(); await settle();
    replies[1]!.reject(new Error("refused")); await settle();
    expect(open()).toEqual([second]);
    expect(second.contains(shownError()!)).toBe(true);
    expect(s.button("Save & Connect").disabled).toBe(false);
  });

  test("the remove alert of a connected host is described by its disconnect warning when the focus first enters it", async () => {
    const s = await screen({ "Desk.Machines": [{ id: "m1", nickname: "box", host: "h", port: 22, user: "u", keyPath: "~/.ssh/id", session: "", active: true }], "Desk.SharedConnections": [], "Desk.AccountProviders": [] });
    // The alert's aria-describedby as the focus first moves into it (showModal's, then Cancel's).
    let focused = s.doc.activeElement, atEntry: string | null | undefined;
    Object.defineProperty(s.doc, "activeElement", { get: () => focused, set: (n: FakeElement | null) => {
      focused = n;
      const alert = s.doc.body.all().find(d => d.getAttribute("role") === "alertdialog" && (d === n || d.contains(n!)));
      if (alert && atEntry === undefined) atEntry = alert.getAttribute("aria-describedby");
    } });
    const row = s.doc.body.all().find(n => n.className.split(" ").includes("host-home-row"))! as FakeElement & { oncontextmenu: (e: unknown) => void };
    row.oncontextmenu({ preventDefault() {}, clientX: 0, clientY: 0 });
    s.button("Delete").click(); await settle();
    const alert = s.doc.body.all().find(n => n.tagName === "dialog" && n.open && n.getAttribute("role") === "alertdialog")!;
    const id = alert.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    expect(atEntry).toBe(id);
    expect(alert.all().find(n => n.id === id)?.text()).toBe("Removing it disconnects you. Remote data on it is not deleted.");
  });

  /** A saved host as Desk.Machines lists it. */
  const host = (nickname: string, user: string) => ({ id: `${user}@h:22`, localId: `local-${user}`, nickname, host: "h", port: 22, user, keyPath: "~/.ssh/id", session: "", active: false });
  /** The row named `nickname`: a saved host's, or a pairing result's. */
  const rowOf = (s: { doc: FakeDocument }, nickname: string, cls = "host-home-row") =>
    s.doc.body.all().find(n => n.className.split(" ").includes(cls) && n.text().includes(nickname)) as (FakeElement & { oncontextmenu: (e: unknown) => void }) | undefined;
  /** The menu of that row, left open. */
  const menuOf = (s: { doc: FakeDocument }, nickname: string, cls?: string) => rowOf(s, nickname, cls)!.oncontextmenu({ preventDefault() {}, clientX: 0, clientY: 0 });
  /** Edit from the menu of the saved host's row named `nickname`. */
  const editHost = async (s: { doc: FakeDocument; button(text: string): FakeElement }, nickname: string) => {
    menuOf(s, nickname);
    s.button("Edit").click(); await settle();
  };
  const editorFields = (s: { doc: FakeDocument }) => s.doc.body.all().find(n => n.className === "host-editor-fields")!;
  const shownError = (s: { doc: FakeDocument }) => s.doc.body.all().find(n => n.className === "form-field-error" && n.shown())?.text();

  test("an Edit of a host whose save is pending opens at once and editable, and its save sends only its own change after that one", async () => {
    const { replies, answer } = deferred();
    let list = [host("box", "u")];
    const s = await screen({ "Desk.Machines": () => list, "Desk.SharedConnections": [], "Desk.AccountProviders": [], "Desk.EditMachine": answer });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    await editHost(s, "box");
    s.type("nickname", "renamed");
    s.button("Save").click(); await settle();
    expect(replies).toHaveLength(1);
    // Escape, then Edit of the same host again while that save is pending: it opens at once.
    open()[0]!.close(); await settle();
    await editHost(s, "box");
    const second = open()[0]!;
    expect(editorFields(s).inert).toBeFalsy();
    expect(s.button("Save").disabled).toBe(false);
    s.type("keyPath", "~/.ssh/other");
    // Its save waits for the pending one, then sends its own change alone, for Go to apply over
    // what that saved.
    s.button("Save").click(); await settle();
    expect(replies).toHaveLength(1);
    list = [host("renamed", "u")];
    replies[0]!.resolve(undefined); await settle();
    expect(replies).toHaveLength(2);
    replies[1]!.resolve(undefined); await settle();
    expect(open()).not.toContain(second);
    expect(s.sent()).toEqual([["Desk.EditMachine", "local-u", "u@h:22", { nickname: "renamed" }], ["Desk.EditMachine", "local-u", "u@h:22", { keyPath: "~/.ssh/other" }]]);
  });

  test("Edit from a menu left open across a save opens what it saved, and its save sends only its own change", async () => {
    const { replies, answer } = deferred();
    let list = [host("box", "u")];
    const s = await screen({ "Desk.Machines": () => list, "Desk.SharedConnections": [], "Desk.AccountProviders": [], "Desk.EditMachine": answer });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    await editHost(s, "box");
    s.type("nickname", "renamed");
    s.button("Save").click(); await settle();
    open()[0]!.close(); await settle();
    // The old row's menu, opened while the save is pending and left open until the rename shows.
    menuOf(s, "box");
    list = [host("renamed", "u")];
    replies[0]!.resolve(undefined); await settle();
    expect(rowOf(s, "renamed")).toBeDefined();
    s.button("Edit").click(); await settle();
    const shown = s.field("nickname").value;
    s.type("keyPath", "~/.ssh/other");
    s.button("Save").click(); await settle();
    replies[1]?.resolve(undefined); await settle();
    expect(s.sent()[1]).toEqual(["Desk.EditMachine", "local-u", "u@h:22", { keyPath: "~/.ssh/other" }]);
    expect(shown).toBe("renamed");
  });

  test("a pairing result's editor reopened while its address change is pending keeps the new address", async () => {
    let list = [host("box", "u")];
    // Go's EditPairedMachine: it patches the profile the row saved (its profile id) wherever it is
    // saved when the write lands, and refuses one no longer saved; each reply held.
    const held: { profileId: string; patch: Record<string, unknown>; release(): void }[] = [];
    const view = { id: "p1", phase: "done", expiresIn: 0, device: "this Mac", approver: "iPhone", retryOpen: false,
      machines: [{ id: "u@h:22", profileId: "local-u", label: "box", host: "h", port: 22, user: "u", result: "saved", reach: "online" }] };
    const s = await screen({
      "Desk.Machines": () => list, "Desk.SharedConnections": [], "Desk.AccountProviders": [], "Desk.PairRequestCurrent": view,
      "Desk.EditPairedMachine": (profileId: string, patch: Record<string, unknown>) => {
        const { promise, resolve } = Promise.withResolvers<boolean>();
        held.push({ profileId, patch, release: () => {
          const i = list.findIndex(p => p.localId === profileId);
          if (i >= 0) { const m = { ...list[i]!, ...patch } as (typeof list)[number]; list = list.with(i, { ...m, id: `${m.user}@${m.host}:${m.port}` }); }
          resolve(i >= 0);
        } });
        return promise;
      },
    });
    await settle();
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    const editResult = async () => { menuOf(s, "box", "host-home-paired-body"); s.button("Edit").click(); await settle(); };
    await editResult();
    s.type("host", "h2");
    s.button("Save").click(); await settle();
    expect(held).toHaveLength(1);
    open()[0]!.close(); await settle();
    // Reopened from the result row while that save is pending (on the address it shows); the
    // first save then lands.
    await editResult();
    const second = open()[0]!;
    held[0]!.release(); await settle();
    s.type("keyPath", "~/.ssh/other");
    s.button("Save").click(); await settle();
    expect(held).toHaveLength(2);
    held[1]!.release(); await settle();
    expect(held.map(h => [h.profileId, h.patch])).toEqual([["local-u", { host: "h2" }], ["local-u", { keyPath: "~/.ssh/other" }]]);
    expect(list).toEqual([{ ...host("box", "u"), id: "u@h2:22", host: "h2", keyPath: "~/.ssh/other" }]);
    expect(shownError(s)).toBeUndefined();
    expect(open()).not.toContain(second);
  });

  test("a control left as it opened, or typed back to how it read, isn't part of the edit", async () => {
    const s = await screen({ "Desk.Machines": [{ ...host("box", "u"), keyPath: "" }], "Desk.SharedConnections": [], "Desk.AccountProviders": [], "Desk.EditMachine": undefined });
    // A password host: its key file field is hidden and saves none.
    await editHost(s, "box");
    s.type("nickname", "box "); s.type("port", " 22");
    s.button("Save").click(); await settle();
    await editHost(s, "box");
    s.type("session", "work");
    s.button("Save").click(); await settle();
    expect(s.sent()).toEqual([["Desk.EditMachine", "local-u", "u@h:22", {}], ["Desk.EditMachine", "local-u", "u@h:22", { session: "work" }]]);
  });

  test("a failed edit shows its error and keeps the draft editable, and the same draft saves again", async () => {
    let failing = true;
    const s = await screen({
      "Desk.Machines": [host("box", "u")], "Desk.SharedConnections": [], "Desk.AccountProviders": [],
      "Desk.EditMachine": () => { if (failing) throw new Error("store unreadable"); },
    });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    await editHost(s, "box");
    s.type("keyPath", "~/.ssh/other");
    s.button("Save").click(); await settle();
    expect(shownError(s)).toBe("store unreadable");
    expect(open()).toHaveLength(1);
    expect(editorFields(s).inert).toBeFalsy();
    expect(s.field("keyPath").value).toBe("~/.ssh/other");
    expect(s.button("Save").disabled).toBe(false);
    failing = false;
    s.button("Save").click(); await settle();
    const edit = ["Desk.EditMachine", "local-u", "u@h:22", { keyPath: "~/.ssh/other" }];
    expect(s.sent()).toEqual([edit, edit]);
    expect(open()).toEqual([]);
  });

  test("a save of a host removed meanwhile shows Go's refusal on its editor and keeps the draft", async () => {
    const gone = "This host is no longer saved, so this edit can't be saved. Close the editor to discard it.";
    const s = await screen({ "Desk.Machines": [host("box", "u")], "Desk.SharedConnections": [], "Desk.AccountProviders": [], "Desk.EditMachine": () => { throw new Error(gone); } });
    await editHost(s, "box");
    s.type("nickname", "renamed");
    s.button("Save").click(); await settle();
    expect(shownError(s)).toBe(gone);
    expect(s.field("nickname").value).toBe("renamed");
    expect(s.button("Save").disabled).toBe(false);
  });

  test("while one host's save is pending, another host's Edit opens at once, keeps its draft and saves without waiting", async () => {
    const { replies, answer } = deferred();
    const s = await screen({ "Desk.Machines": [host("alpha", "a"), host("beta", "b")], "Desk.SharedConnections": [], "Desk.AccountProviders": [], "Desk.EditMachine": answer });
    const open = () => s.doc.body.all().filter(n => n.tagName === "dialog" && n.open);
    await editHost(s, "alpha");
    s.type("nickname", "alpha2");
    s.button("Save").click(); await settle();
    open()[0]!.close(); await settle();
    await editHost(s, "beta");
    const second = open()[0]!;
    expect(s.field("nickname").value).toBe("beta");
    expect(s.button("Save").disabled).toBe(false);
    s.type("nickname", "beta2");
    replies[0]!.resolve(undefined); await settle();
    expect(open()).toEqual([second]);
    expect(s.field("nickname").value).toBe("beta2");
    s.button("Save").click(); await settle();
    expect(replies).toHaveLength(2);
    replies[1]!.resolve(undefined); await settle();
    expect(s.sent()).toEqual([["Desk.EditMachine", "local-a", "a@h:22", { nickname: "alpha2" }], ["Desk.EditMachine", "local-b", "b@h:22", { nickname: "beta2" }]]);
  });

  test("first-launch AccountWelcome offers Try offline demo and connects demo when tapped", async () => {
    const savedStorage = G.localStorage;
    const store = new Map<string, string>();
    G.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    try {
      const s = await screen({
        "Desk.Machines": [], "Desk.SharedConnections": [],
        "Desk.AccountProviders": ["google"], "Desk.AccountState": { signedIn: false, persistent: true },
        "Desk.ConnectDemo": undefined,
      });
      const demoBtn = s.doc.body.all().find(n => n.tagName === "button" && n.dataset.smoke === "welcome-demo" && n.shown());
      expect(demoBtn).toBeDefined();
      expect(demoBtn!.text()).toBe("Try offline demo");
      demoBtn!.click();
      await settle();
      expect(s.sent()).toEqual([["Desk.ConnectDemo"]]);
    } finally {
      G.localStorage = savedStorage;
    }
  });

  test("promptPassword opens Connect dialog, distinguishes connected/cancelled/error, and aborts on signal", async () => {
    const pwMachine = { ...host("lab", "ops"), keyPath: "" };
    let failSelect = false;
    const s = await screen({
      "Desk.Machines": [pwMachine], "Desk.SharedConnections": [], "Desk.AccountProviders": [],
      "Desk.SelectMachine": () => { if (failSelect) throw new Error("a password is required"); },
    });
    const pending = s.hostsHandle.promptPassword(pwMachine);
    await settle();
    const dialog = s.doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
    expect(dialog).toBeDefined();
    expect(dialog.text()).toContain("Connect to lab");
    const pwInput = dialog.all().find(n => n.tagName === "input" && n.type === "password")!;
    pwInput.value = "hunter2";
    dialog.returnValue = "connect";
    dialog.close();
    expect(await pending).toBe("connected");
    await settle();
    expect(s.sent()).toEqual([["Desk.SelectMachine", "ops@h:22", "hunter2"]]);

    // Cancelling returns "cancelled" without calling Desk.SelectMachine.
    const cancelled = s.hostsHandle.promptPassword(pwMachine);
    await settle();
    const dialog2 = s.doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
    dialog2.returnValue = "";
    dialog2.close();
    expect(await cancelled).toBe("cancelled");
    expect(s.sent()).toHaveLength(1);

    // A selectMachine failure returns "error" (not "cancelled") so pending activations survive retry.
    failSelect = true;
    const errored = s.hostsHandle.promptPassword(pwMachine);
    await settle();
    const dialog3 = s.doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
    dialog3.returnValue = "connect";
    dialog3.close();
    expect(await errored).toBe("error");

    // Aborting the signal closes the open prompt immediately.
    failSelect = false;
    const ac = new AbortController();
    const aborted = s.hostsHandle.promptPassword(pwMachine, ac.signal);
    await settle();
    expect(s.doc.body.all().filter(n => n.tagName === "dialog" && n.open)).toHaveLength(1);
    ac.abort();
    expect(await aborted).toBe("cancelled");
    expect(s.doc.body.all().filter(n => n.tagName === "dialog" && n.open)).toHaveLength(0);
  });

  test("on Android, blank Add host defaults to Password and Tailscale wording says this device", async () => {
    const doc = new FakeDocument();
    const create = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => Object.assign(create(tag), { cloneNode(this: FakeElement) { const copy = create(tag); copy.className = this.className; return copy; } });
    Object.assign(G, {
      document: doc, window: doc.defaultView, ResizeObserver: class { observe() {} }, innerWidth: 800, innerHeight: 600,
      HTMLInputElement: { [Symbol.hasInstance]: (n: unknown) => (n as FakeElement)?.tagName === "input" },
      mygo: {
        platform: "android",
        callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
        on: () => () => {},
        call: async (method: string) => method === "Desk.Machines" || method === "Desk.SharedConnections" || method === "Desk.AccountProviders" ? [] : undefined,
      },
    });
    const container = doc.createElement("div"); doc.body.append(container);
    const form = doc.createElement("form"); form.id = "connect-form-android";
    for (const name of ["host", "port", "user", "keyPath", "password", "session"]) {
      const inp = doc.createElement("input"); inp.name = name;
      Object.assign(inp, { setCustomValidity() {} });
      form.append(inp);
    }
    Object.assign(form, { elements: { namedItem: (name: string) => form.all().find(n => n.tagName === "input" && n.name === name) ?? null }, reportValidity: () => true });
    initHosts(container as unknown as HTMLElement, form as unknown as HTMLFormElement, () => {}, async () => doc.createElement("span") as unknown as HTMLElement, () => {}, () => {});
    await settle();
    expect(container.text()).toContain("Tailscale is connected on this device and your computer.");
    const addBtn = doc.body.all().find(n => n.tagName === "button" && n.text() === "Add host" && n.shown())!;
    addBtn.click();
    await settle();
    const pwRadio = doc.body.all().find(n => n.tagName === "button" && n.text() === "Password" && n.shown())!;
    expect(pwRadio.getAttribute("aria-checked")).toBe("true");
  });
});

describe("a saved host's edit as a field patch", () => {
  const opened = { nickname: "box", host: "h", port: 22, user: "u", keyPath: "~/.ssh/id", session: "" };

  test("the patch holds only the fields the form changed, each as the form has it now", () => {
    expect(patchOf(opened, opened)).toEqual({});
    expect(patchOf(opened, { ...opened, keyPath: "~/.ssh/other" })).toEqual({ keyPath: "~/.ssh/other" });
    expect(patchOf(opened, { ...opened, nickname: "", port: 2222 })).toEqual({ nickname: "", port: 2222 });
    // A port the form read as refused when it opened is a change once fixed.
    expect(patchOf({ ...opened, port: null }, opened)).toEqual({ port: 22 });
  });

  test("an editor opens on the profile found by its own id across an address change, or on none", () => {
    const profile = { id: "u@h:22", localId: "l1", ...opened, active: false };
    const moved = { ...profile, id: "u@h2:22", host: "h2" };
    expect(latestProfile([moved], profile)).toBe(moved);
    expect(latestProfile([], profile)).toBeUndefined();
    expect(latestProfile([moved, { ...moved, id: "x" }], profile)).toBeUndefined();
    const legacy = { ...profile, localId: undefined };
    expect(latestProfile([profile], legacy)).toBe(profile);
    expect(latestProfile([moved], legacy)).toBeUndefined();
  });
});

describe("the modal focus trap", () => {
  test("Tab wraps past controls in an inert subtree or disabled ones", () => {
    const G = globalThis as Record<string, unknown>;
    const was = G.document;
    let focused: unknown = null;
    const keydown: ((event: unknown) => void)[] = [];
    /** A drawn control the FOCUSABLE query returns; `inert`: inside an inert subtree (a parent
     *  with `inert` set, as HTMLElement.inert reflects the attribute). */
    const control = (o: { inert?: boolean; disabled?: boolean } = {}) => ({
      isConnected: true, inert: false, parentElement: o.inert ? { inert: true, parentElement: null } : null,
      getClientRects: () => [{}], matches: (s: string) => s === ":disabled" && !!o.disabled, focus() { focused = this; },
    });
    const close = control(), nickname = control({ inert: true }), radio = control({ disabled: true }), cancel = control(), save = control({ inert: true });
    const dialog = {
      isConnected: true, setAttribute() {}, showModal() {}, querySelectorAll: () => [close, nickname, radio, cancel, save],
      addEventListener: (type: string, listener: (event: unknown) => void) => { if (type === "keydown") keydown.push(listener); },
    };
    G.document = { get activeElement() { return focused; }, body: { append() {} } };
    try {
      openModal(dialog as unknown as HTMLDialogElement, { kind: "dialog" });
      expect(focused).toBe(close);
      const tab = (shiftKey: boolean) => { let prevented = false; for (const l of keydown) l({ key: "Tab", shiftKey, preventDefault: () => { prevented = true; } }); return prevented; };
      focused = cancel;
      expect(tab(false)).toBe(true);
      expect(focused).toBe(close);
      expect(tab(true)).toBe(true);
      expect(focused).toBe(cancel);
    } finally { G.document = was; }
  });
});
