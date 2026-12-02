// The host editor's rules (hostEditor.ts), and the Add host dialog run through the host screen
// (hosts.ts initHosts) on test/fakeDom.ts, its form validated as a browser does (a disabled
// control is left out; a hidden one is not).
import { afterEach, describe, expect, test } from "bun:test";
import { hostEditorView, keyPathOf, moreSummary, parsePort, signInOf } from "../src/hostEditor";
import { initHosts } from "../src/hosts";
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

  test("a saved or prefilled host without a key file signs in with a password; a blank Add starts on the key file", () => {
    expect(signInOf({ keyPath: "" })).toBe("password");
    expect(signInOf({ keyPath: "  " })).toBe("password");
    expect(signInOf({ keyPath: "~/.ssh/id" })).toBe("key");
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
  const saved = { document: G.document, mygo: G.mygo, ResizeObserver: G.ResizeObserver, window: G.window, HTMLInputElement: G.HTMLInputElement };
  afterEach(() => { Object.assign(G, saved); });
  const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

  /** The host screen on a fake document and bridge; `answers` by Desk method. */
  async function screen(answers: Record<string, unknown>) {
    const doc = new FakeDocument();
    const calls: unknown[][] = [];
    Object.assign(G, {
      document: doc, window: doc.defaultView, ResizeObserver: class { observe() {} },
      HTMLInputElement: { [Symbol.hasInstance]: (n: unknown) => (n as FakeElement)?.tagName === "input" },
      mygo: { on: () => () => {}, call: async (method: string, ...args: unknown[]) => { calls.push([method, ...args]); return answers[method]; } },
    });
    const container = doc.createElement("div"); doc.body.append(container);
    // index.html's #connect-form: its named inputs (user and host required), validated as a
    // browser does at submit: an enabled control that is required and empty, or carries a custom
    // error, refuses it, hidden or not.
    const form = doc.createElement("form"); form.id = "connect-form";
    const errors = new Map<FakeElement, string>();
    const controls = ["user", "host", "keyPath", "password", "session", "port"].map(name => {
      const input = doc.createElement("input"); input.name = name;
      Object.assign(input, { required: name === "user" || name === "host", setCustomValidity: (m: string) => errors.set(input, m) });
      return input;
    });
    form.append(...controls);
    const inputs = () => form.all().filter(n => n.tagName === "input" && !n.disabled) as (FakeElement & { required?: boolean })[];
    Object.assign(form, {
      elements: { namedItem: (name: string) => form.all().find(n => n.tagName === "input" && n.name === name) ?? null },
      reportValidity: () => inputs().every(n => !errors.get(n) && !(n.required && !n.value)),
    });
    initHosts(container as unknown as HTMLElement, form as unknown as HTMLFormElement, () => {}, async () => doc.createElement("span") as unknown as HTMLElement, () => {}, () => {});
    await settle();
    const field = (name: string) => (form as unknown as HTMLFormElement).elements.namedItem(name) as unknown as FakeElement;
    const type = (name: string, value: string) => { const input = field(name); input.value = value; input.dispatchEvent(new Event("input")); };
    const button = (text: string) => doc.body.all().find(n => n.tagName === "button" && n.text() === text && n.shown())!;
    const submit = async () => { form.dispatchEvent(new Event("submit")); await settle(); };
    const sent = () => calls.filter(c => c[0] === "Desk.Connect" || c[0] === "Desk.SaveMachine");
    return { doc, container, field, type, button, submit, sent };
  }

  /** Add host with nickname, user and host filled. */
  async function adding(answers: Record<string, unknown> = {}) {
    const s = await screen({ "Desk.Machines": [], "Desk.AccountProviders": [], ...answers });
    s.button("Add host").click();
    s.type("nickname", "box"); s.type("user", "u"); s.type("host", "h");
    return s;
  }

  test("index.html's port field has no browser rule of its own that could cut or refuse what parsePort reads", async () => {
    const markup = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const port = /<input[^>]*name="port"[^>]*>/.exec(markup)![0];
    expect(port).not.toMatch(/maxlength|pattern|type="number"/);
  });

  test("the whole port is read: leading zeros keep the number, and a sixth digit is refused, not cut", async () => {
    const s = await adding();
    s.type("keyPath", "~/.ssh/id"); s.type("port", "002222");
    await s.submit();
    expect(s.sent()).toEqual([["Desk.Connect", { nickname: "box", host: "h", port: 2222, user: "u", keyPath: "~/.ssh/id", session: "" }, ""]]);
    const t = await adding();
    t.type("keyPath", "~/.ssh/id"); t.type("port", "123456");
    await t.submit();
    expect(t.sent()).toEqual([]);
    expect(t.doc.body.text()).toContain("Use 1 to 65535.");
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
});
