import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import postcss from "postcss";
import { askFormCard, askFormState } from "../src/askFormCard";
import type { AskForm } from "../src/askFormModel";
import { ChatTail } from "../src/chatTail";
import { selfCopyingCodeBlock } from "../src/codeBlock";
import { ComposerEditor } from "../src/composer";
import { placeFloating } from "../src/menu";
import * as motion from "../src/motion";
import { showToast } from "../src/notices";
import { FakeDocument, FakeElement } from "./fakeDom";

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let doc: FakeDocument;
let cssVars: Record<string, string>;

beforeEach(() => {
  doc = new FakeDocument();
  Object.assign(doc, {
    createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    createDocumentFragment: () => doc.createElement("#fragment"),
  });
  cssVars = {};
  const globals: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeElement,
    HTMLButtonElement: class {},
    HTMLInputElement: class {},
    HTMLDetailsElement: class {},
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    devicePixelRatio: 1,
    innerWidth: 1000,
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: (name: string) => cssVars[name] ?? "" }),
    mygo: { callWith(method: string, args: unknown[]) { return this.call(method, ...args); }, call: () => new Promise(() => {}), on: () => () => {}, once: () => () => {} },
  };
  for (const [k, v] of Object.entries(globals)) {
    saved[k] = G[k];
    G[k] = v;
  }
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) G[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
});

test("ChatTail.working preserves the 3 pulsing dots node across intent updates", () => {
  const tail = new ChatTail();
  const row1 = tail.working(true, "Reading files") as unknown as FakeElement;
  expect(row1).not.toBeNull();
  const dots1 = row1.querySelector(".chat-working-dots")!;
  const text1 = row1.querySelector(".chat-working-text")!;
  expect(dots1.children).toHaveLength(3);
  expect(text1.textContent).toBe("Reading files");
  expect(dots1.inserted).toBe(1);

  const row2 = tail.working(true, "Editing src/motion.ts") as unknown as FakeElement;
  expect(row2).toBe(row1);
  expect(row2.querySelector(".chat-working-dots")).toBe(dots1);
  expect(dots1.inserted).toBe(1);
  expect(row2.querySelector(".chat-working-text")).toBe(text1);
  expect(text1.textContent).toBe("Editing src/motion.ts");
  expect(row2.getAttribute("aria-label")).toBe("Working: Editing src/motion.ts");
});

test("selfCopyingCodeBlock mutates Copy button in place, preserving DOM, scrollLeft and focus", () => {
  // The Copied state's reset is a timer: run here, on this test's document, not in a later file's.
  jest.useFakeTimers();
  try {
    const block = selfCopyingCodeBlock("const a = 1;\nconst b = 2;", "ts", true) as unknown as FakeElement;
    doc.body.append(block);
    const scroll = block.querySelector(".gcode-scroll")! as FakeElement & { scrollLeft?: number };
    scroll.scrollLeft = 140;
    const btn = block.querySelector("button")!;
    btn.focus();
    expect(doc.activeElement).toBe(btn);
    expect(btn.getAttribute("aria-label")).toBe("Copy code");

    btn.click();

    expect(doc.body.children[0]).toBe(block);
    expect(block.querySelector(".gcode-scroll")).toBe(scroll);
    expect(scroll.scrollLeft).toBe(140);
    expect(block.querySelector("button")).toBe(btn);
    expect(doc.activeElement).toBe(btn);
    expect(btn.classList.contains("copied")).toBe(true);
    expect(btn.getAttribute("aria-label")).toBe("Copied");
    expect(btn.text()).toContain("Copied");

    const oneLine = selfCopyingCodeBlock("echo hi", null, false) as unknown as FakeElement;
    doc.body.append(oneLine);
    const glyphBtn = oneLine.querySelector("button")!;
    glyphBtn.focus();
    glyphBtn.click();
    expect(doc.body.children[1]).toBe(oneLine);
    expect(doc.activeElement).toBe(glyphBtn);
    expect(glyphBtn.classList.contains("copied")).toBe(true);
    expect(glyphBtn.getAttribute("aria-label")).toBe("Copied");

    // 1.6s on, both buttons read Copy code again, still the same buttons with the focus kept.
    jest.advanceTimersByTime(1600);
    expect(block.querySelector("button")).toBe(btn);
    expect(btn.classList.contains("copied")).toBe(false);
    expect(btn.getAttribute("aria-label")).toBe("Copy code");
    expect(btn.text()).toContain("Copy");
    expect(btn.text()).not.toContain("Copied");
    expect(oneLine.querySelector("button")).toBe(glyphBtn);
    expect(glyphBtn.classList.contains("copied")).toBe(false);
    expect(glyphBtn.getAttribute("aria-label")).toBe("Copy code");
    expect(doc.activeElement).toBe(glyphBtn);
  } finally {
    jest.useRealTimers();
  }
});

test("animateDisclosures captures pre-toggle height on keyboard Enter/Space and deduplicates binding", () => {
  cssVars["--motion-quick-duration"] = "150ms";
  motion.animateDisclosures(doc.body as unknown as HTMLElement);
  motion.animateDisclosures(doc.body as unknown as HTMLElement);
  expect(doc.body.count("keydown")).toBe(1);
  expect(doc.body.count("click")).toBe(1);

  let detailsHeight = 24;
  const details = doc.createElement("details");
  details.getBoundingClientRect = () => ({ left: 0, top: 0, right: 100, bottom: detailsHeight, width: 100, height: detailsHeight });
  const summary = doc.createElement("summary") as FakeElement & { closest?: (sel: string) => FakeElement | null };
  summary.closest = (sel: string) => (sel === "summary" ? summary : null);
  details.append(summary);
  doc.body.append(details);

  const keydown = Object.assign(new Event("keydown", { bubbles: true }), { key: "Enter" });
  Object.defineProperty(keydown, "target", { value: summary });
  doc.body.dispatchEvent(keydown);

  detailsHeight = 120;
  const toggle = new Event("toggle");
  Object.defineProperty(toggle, "target", { value: details });
  doc.body.dispatchEvent(toggle);

  expect(details.style.transition).toBe("height var(--motion-quick-duration) var(--motion-quick-ease)");
  expect(details.style.height).toBe("120px");
});

test("web bootstrap wires animateDisclosures alongside applyMotions", () => {
  const webMain = readFileSync(new URL("../src/web/main.ts", import.meta.url), "utf8");
  expect(webMain).toContain("animateDisclosures");
  expect(webMain).toContain("animateDisclosures(document.body)");
});

test("askFormCard prepends spinner + aria-busy on submit while sending and tracks directional stepDir", () => {
  const form: AskForm = {
    intro: "Deploy check",
    fields: [
      { name: "env", kind: "choice", title: "Target?", options: [{ value: "prod", label: "Prod", checked: true }] },
      { name: "notes", kind: "text", title: "Notes?" },
    ],
  };
  const state = askFormState(form);
  const host = doc.createElement("section");
  const draw = (sending = false) => {
    host.replaceChildren(...(askFormCard({
      form,
      state,
      answerable: true,
      waiting: null,
      sending,
      problem: null,
      surface: "chat",
      changed: () => draw(sending),
      submit: () => {},
      terminal: () => {},
      dismiss: null,
    }) as unknown as FakeElement[]));
  };
  doc.body.append(host);
  draw(false);

  // Step 0 -> Step 1: forward (+1)
  host.querySelector(".ask-form-next")!.click();
  expect(state.step).toBe(1);
  expect(state.stepDir).toBe(1);

  // Step 1 -> Step 0: backward (-1)
  host.querySelector(".ask-form-link")!.click();
  expect(state.step).toBe(0);
  expect(state.stepDir).toBe(-1);

  // Review step while sending: spinner + aria-busy="true"
  state.step = 2;
  draw(true);
  const submit = host.querySelector(".ask-form-submit")!;
  expect(submit.disabled).toBe(true);
  expect(submit.getAttribute("aria-busy")).toBe("true");
  expect(submit.querySelector(".spinner")).not.toBeNull();
  expect(submit.text()).toContain("Sending…");
});

test("setPillVisible animates exit before hiding when motion is active and hides synchronously when still", () => {
  const pill = doc.createElement("button") as unknown as HTMLElement & FakeElement;
  pill.hidden = true;
  doc.body.append(pill);

  const setPillVisible = (motion as { setPillVisible?: typeof motion.setPillVisible }).setPillVisible;
  expect(typeof setPillVisible).toBe("function");
  cssVars["--motion-quick-duration"] = "150ms";
  setPillVisible!(pill, true);
  expect(pill.hidden).toBe(false);
  expect(pill.dataset.shown).toBe("true");
  expect(pill.getAttribute("aria-hidden")).toBeNull();

  setPillVisible!(pill, false);
  expect(pill.dataset.shown).toBe("false");
  expect(pill.getAttribute("aria-hidden")).toBe("true");
  expect(pill.hidden).toBe(false); // waiting for transitionend

  const end = Object.assign(new Event("transitionend"), { propertyName: "opacity" });
  pill.dispatchEvent(end);
  expect(pill.hidden).toBe(true);

  // Under .holds-still, hide is immediate
  doc.documentElement.className = "holds-still";
  setPillVisible!(pill, true);
  expect(pill.hidden).toBe(false);
  setPillVisible!(pill, false);
  expect(pill.hidden).toBe(true);
});

test("placeFloating sets transformOrigin toward its anchor across flip/align positions", () => {
  const menu = doc.createElement("div");
  // Its layout size: placeFloating reads offsetWidth/Height, not the drawn (entry-scaled) box.
  Object.assign(menu, { offsetWidth: 200, offsetHeight: 160 });

  placeFloating(menu as unknown as HTMLElement, { left: 100, top: 100, right: 160, bottom: 132 }, "bottom", "start", 6);
  expect(menu.style.transformOrigin).toBe("top left");

  placeFloating(menu as unknown as HTMLElement, { left: 820, top: 100, right: 900, bottom: 132 }, "bottom", "end", 6);
  expect(menu.style.transformOrigin).toBe("top right");

  placeFloating(menu as unknown as HTMLElement, { left: 100, top: 720, right: 160, bottom: 760 }, "bottom", "start", 6);
  expect(menu.style.transformOrigin).toBe("bottom left");

  placeFloating(menu as unknown as HTMLElement, { left: 850, top: 100, right: 980, bottom: 132 }, "right", "start", 2);
  expect(menu.style.transformOrigin).toBe("top right");
});

test("ComposerEditor keeps live pointer drag un-transitioned and enables snap transition on release and keyboard toggle", () => {
  cssVars["--motion-grow-duration"] = "340ms";
  const card = doc.createElement("div");
  const input = doc.createElement("textarea");
  input.value = "line 1\nline 2\nline 3\nline 4";
  doc.body.append(card);
  card.append(input);
  let layouts = 0;
  const editor = new ComposerEditor(card as unknown as HTMLElement, input as unknown as HTMLTextAreaElement, () => { layouts++; });
  editor.update(4, 400, 24);

  const handle = editor.handle as unknown as {
    onpointerdown: (e: unknown) => void;
    onpointerup: (e: unknown) => void;
    onclick: (e: unknown) => void;
  };
  handle.onpointerdown({ button: 0, pointerId: 1, clientY: 300, timeStamp: 10, preventDefault() {} });
  expect(card.dataset.dragging).toBe("true");
  expect(card.dataset.snapping).toBe("false");

  handle.onpointerup({ clientY: 300, timeStamp: 20 });
  expect(card.dataset.dragging).toBe("false");
  expect(card.dataset.snapping).toBe("true");
  expect(layouts).toBe(1);

  handle.onclick({ detail: 0 });
  expect(card.dataset.snapping).toBe("true");
  expect(layouts).toBe(2);
  editor.dispose();
});

test("Wave 1 motion CSS rules are present across mode switcher, disclosures, topics fold, tooltips, and tactile controls", () => {
  const hasRule = (file: string, fragment: string) => {
    const root = postcss.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
    let found = false;
    root.walkRules(r => { if (r.selector.includes(fragment)) found = true; });
    return found;
  };
  expect(hasRule("../src/interaction.css", ".mode-thumb")).toBe(true);
  expect(hasRule("../src/interaction.css", "details[open] > summary > .chat-work-chevron")).toBe(true);
  expect(hasRule("../src/topics.css", ".topics-sidebar[data-open=\"true\"]")).toBe(true);
  expect(hasRule("../src/topics.css", '.topics-proposals-bar[data-shown="true"]')).toBe(true);
  expect(hasRule("../src/components/forms.css", ".settings-switch:active:not(:disabled)::before")).toBe(true);
  expect(hasRule("../src/components/controls.css", '.tooltip[data-side="bottom"]')).toBe(true);
  expect(hasRule("../src/buttons.css", "button.icon-button:active")).toBe(true);
});

test("showToast animates height+opacity collapse before removal when motion is active and removes synchronously when still", async () => {
  cssVars["--motion-quick-duration"] = "150ms";
  const toast = showToast({ title: "Saved", duration: null });
  const el = toast.element as unknown as FakeElement;
  let resolveAnim!: () => void;
  let animatedFrames: unknown[] | null = null;
  el.animate = ((frames: unknown[]) => {
    animatedFrames = frames;
    return { cancel() {}, finish() {}, finished: new Promise<void>(r => { resolveAnim = r; }), onfinish: null };
  }) as unknown as FakeElement["animate"];

  toast.dismiss();
  expect(animatedFrames).not.toBeNull();
  expect(el.isConnected).toBe(true);
  expect(el.getAttribute("aria-hidden")).toBe("true");

  resolveAnim();
  await Promise.resolve();
  await Promise.resolve();
  expect(el.isConnected).toBe(false);

  // Under .holds-still, dismissal removes synchronously without animating
  doc.documentElement.className = "holds-still";
  const stillToast = showToast({ title: "Still", duration: null });
  stillToast.dismiss();
  expect((stillToast.element as unknown as FakeElement).isConnected).toBe(false);
});
