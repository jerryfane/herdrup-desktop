import { expect, test } from "bun:test";
import { bindContextMenu, openMenu } from "../src/menu";
import { selectPicker } from "../src/selectPicker";
import { FakeDocument, FakeElement } from "./fakeDom";

function page() {
 const doc = new FakeDocument();
 const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
 const globals: Record<string, unknown> = {
  document: doc, HTMLElement: FakeElement, innerWidth: 1000, innerHeight: 800,
  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
   if (!listeners.has(type)) listeners.set(type, new Set());
   listeners.get(type)!.add(listener);
  },
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) { listeners.get(type)?.delete(listener); },
 };
 const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const));
 for (const [key, value] of Object.entries(globals)) (globalThis as Record<string, unknown>)[key] = value;
 const key = (name: string) => {
  const event = new Event("keydown", { cancelable: true }) as KeyboardEvent;
  Object.defineProperty(event, "key", { value: name });
  for (const listener of [...(listeners.get("keydown") ?? [])]) {
   if (typeof listener === "function") listener(event);
   else listener.handleEvent(event);
  }
  return event;
 };
 const fire = (type: string, target: unknown) => {
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, "target", { value: target });
  for (const listener of [...(listeners.get(type) ?? [])]) {
   if (typeof listener === "function") listener(event);
   else listener.handleEvent(event);
  }
  return event;
 };
 return {
  doc, key, fire,
  restore() {
   for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
   }
  },
 };
}

function picker(doc: FakeDocument, labels: string[], selected = 0) {
 const options = labels.map((text, i) => ({ text, textContent: text, dataset: {}, value: text.toLowerCase(), disabled: false, selected: i === selected }));
 const select = doc.createElement("select");
 Object.defineProperties(select, {
  options: { value: options },
  selectedOptions: { get: () => options.filter(option => option.selected) },
  value: {
   get: () => options.find(option => option.selected)?.value ?? "",
   set: (value: string) => { for (const option of options) option.selected = option.value === value; },
  },
 });
 const trigger = selectPicker(select as unknown as HTMLSelectElement, doc.createElement("span") as unknown as Node, "") as unknown as FakeElement;
 doc.body.append(trigger);
 return { select, trigger, label: () => trigger.children[0]!.textContent };
}

test("End and Home reveal keyboard-highlighted items inside a long menu without scrolling the page", () => {
 const { doc, key, restore } = page();
 const menu = openMenu(Array.from({ length: 60 }, (_, i) => ({ label: `Saved prompt ${i + 1}` })));
 try {
  const element = doc.body.children.find(child => child.className === "ui-menu")!;
  const items = element.children;
  doc.body.scrollTop = 42;
  element.getBoundingClientRect = () => ({ top: 100, bottom: 200, left: 0, right: 200, width: 200, height: 100 });
  items.forEach((item, index) => {
   item.getBoundingClientRect = () => ({ top: 100 + index * 20 - element.scrollTop, bottom: 120 + index * 20 - element.scrollTop, left: 0, right: 200, width: 200, height: 20 });
  });
  key("End");
  expect(doc.activeElement).toBe(items[59]);
  expect(element.scrollTop).toBe(1100);
  expect(doc.body.scrollTop).toBe(42);
  key("Home");
  expect(doc.activeElement).toBe(items[0]);
  expect(element.scrollTop).toBe(0);
 } finally { menu.close(); restore(); }
});

test("typing in a submenu starts a new prefix after opening it from the parent", () => {
 const { doc, key, restore } = page();
 const menu = openMenu([
  { label: "Delete a prompt", sub: [{ label: "Saved prompt 1" }, { label: "Saved prompt 2" }] },
 ]);
 try {
  key("d");
  key("ArrowRight");
  const sub = doc.body.children.find(child => child.className === "ui-menu ui-submenu")!;
  expect(doc.activeElement).toBe(sub.children[0]);
  key("s");
  expect(doc.activeElement).toBe(sub.children[1]);
 } finally { menu.close(); restore(); }
});

test("a picker reflects its select after a change listener restores a rejected value", () => {
 const { doc, restore } = page();
 try {
  const { select, trigger, label } = picker(doc, ["Always", "Off"]);
  select.addEventListener("change", () => { select.value = "always"; });
  trigger.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "o" }));
  expect(select.value).toBe("always");
  expect(label()).toBe("Always");
 } finally { restore(); }
});

test("typing in a different picker starts a new prefix after the first picker loses focus", () => {
 const { doc, restore } = page();
 const originalNow = Date.now;
 Date.now = () => originalNow() + 2000;
 try {
  const mode = picker(doc, ["Always", "Toggle"]);
  const typing = picker(doc, ["Auto", "Off"]);
  mode.trigger.focus();
  mode.trigger.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "t" }));
  expect(mode.select.value).toBe("toggle");
  mode.trigger.dispatchEvent(new Event("blur"));
  typing.trigger.focus();
  typing.trigger.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "o" }));
  expect(typing.select.value).toBe("off");
  expect(typing.label()).toBe("Off");
 } finally { Date.now = originalNow; restore(); }
});

test("a context menu leaves its row's aria-expanded alone and a primary press on the row is not swallowed", () => {
 const { doc, fire, restore } = page();
 const row = doc.createElement("div") as unknown as FakeElement;
 doc.body.append(row);
 bindContextMenu(row as unknown as HTMLElement, () => {});
 row.focus();
 const menu = openMenu([{ label: "Rename" }]);
 try {
  expect(row.getAttribute("aria-expanded")).toBeNull();
  fire("pointerdown", row);
  expect(menu.open).toBe(false);
  expect(row.getAttribute("aria-expanded")).toBeNull();
  expect(fire("click", row).defaultPrevented).toBe(false);
 } finally { menu.close(); restore(); }
});

test("a dropdown trigger is marked expanded while open and its closing click is swallowed", () => {
 const { doc, fire, restore } = page();
 const trigger = doc.createElement("button") as unknown as FakeElement;
 trigger.setAttribute("aria-haspopup", "menu");
 doc.body.append(trigger);
 const menu = openMenu([{ label: "Rename" }], { trigger: trigger as unknown as HTMLElement });
 try {
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fire("pointerdown", trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(fire("click", trigger).defaultPrevented).toBe(true);
 } finally { menu.close(); restore(); }
});

test("a submenu with no room on either side opens only when chosen, in place of its menu with Back", () => {
 const { doc, key, restore } = page();
 (globalThis as Record<string, unknown>).innerWidth = 150;
 const menu = openMenu([{ label: "Delete a prompt", sub: [{ label: "Saved prompt 1" }] }]);
 try {
  const root = doc.body.children.find(child => child.className === "ui-menu")!;
  const item = root.children[0]!;
  root.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100 });
  item.dispatchEvent(new Event("pointermove"));
  expect(doc.body.children.some(child => child.className === "ui-menu ui-submenu")).toBe(false);
  key("d");
  key("ArrowRight");
  const sub = doc.body.children.find(child => child.className === "ui-menu ui-submenu")!;
  expect(root.style.display).toBe("none");
  expect(sub.children[0]!.dataset.label).toBe("Back");
  expect(doc.activeElement).toBe(sub.children[0]);
  key("Enter");
  expect(doc.body.children.includes(sub)).toBe(false);
  expect(root.style.display).toBe("");
  expect(doc.activeElement).toBe(item);
  expect(menu.open).toBe(true);
 } finally { menu.close(); restore(); }
});

test("a submenu opened in place of its menu by a click takes focus on its Back item", () => {
 const { doc, key, restore } = page();
 (globalThis as Record<string, unknown>).innerWidth = 150;
 const menu = openMenu([{ label: "Move to folder", sub: [{ label: "Folder 1" }] }]);
 try {
  const root = doc.body.children.find(child => child.className === "ui-menu")!;
  const item = root.children[0]!;
  root.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100 });
  item.dispatchEvent(new Event("click"));
  const sub = doc.body.children.find(child => child.className === "ui-menu ui-submenu")!;
  expect(root.style.display).toBe("none");
  expect(doc.activeElement).toBe(sub.children[0]);
  key("Enter");
  expect(root.style.display).toBe("");
  expect(doc.activeElement).toBe(item);
 } finally { menu.close(); restore(); }
});
