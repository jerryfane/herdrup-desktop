import { afterEach, expect, test } from "bun:test";
import { tooltip, wireTooltipWindow } from "../src/tooltip";
import { FakeDocument, FakeElement } from "./fakeDom";

// A page has HTMLElement: window listeners other modules wired earlier in the run (menu.ts) test
// event targets against it.
const G = globalThis as { document?: unknown; getComputedStyle?: unknown; innerWidth?: unknown; HTMLElement?: unknown };
const saved = { document: G.document, getComputedStyle: G.getComputedStyle, innerWidth: G.innerWidth, HTMLElement: G.HTMLElement };
afterEach(() => { Object.assign(G, saved); });
// As main.ts does at startup: this file's window events reach the tooltips.
wireTooltipWindow(globalThis as unknown as Window);

function page() {
 const doc = new FakeDocument();
 G.document = doc; G.getComputedStyle = () => ({ getPropertyValue: () => "" }); G.innerWidth = 1000; G.HTMLElement = FakeElement;
 const b = doc.createElement("button"); b.setAttribute("aria-label", "Refresh"); doc.body.append(b);
 return { doc, b };
}
/** A key or a press anywhere in the window, as the browser sends it. */
function windowEvent(type: string, key = "") {
 const event = Object.assign(new Event(type, { cancelable: true }), { key });
 dispatchEvent(event);
 return event;
}

test("keyboard focus shows the tooltip as the control's description; Escape hides only it", () => {
 const { doc, b } = page();
 b.setAttribute("aria-describedby", "hint");
 tooltip(b, "Refresh", "⌘R");
 windowEvent("keydown", "Tab"); b.dispatchEvent(new Event("focus"));
 const tip = doc.getElementById("tooltip")!;
 expect(tip.getAttribute("role")).toBe("tooltip");
 expect(tip.hidden).toBe(false);
 expect(tip.text()).toBe("Refresh⌘R");
 expect(b.getAttribute("aria-describedby")).toBe("hint tooltip");
 expect(windowEvent("keydown", "Escape").defaultPrevented).toBe(true);
 expect(tip.hidden).toBe(true);
 expect(b.getAttribute("aria-describedby")).toBe("hint");
 // The next Escape is the page's again (a dialog under the control closes).
 expect(windowEvent("keydown", "Escape").defaultPrevented).toBe(false);
});

test("the focus a click gives shows no tooltip", () => {
 const { doc, b } = page();
 tooltip(b, "Refresh");
 windowEvent("pointerdown"); b.dispatchEvent(new Event("focus"));
 expect(doc.getElementById("tooltip")).toBeNull();
 expect(b.getAttribute("aria-describedby")).toBeNull();
});

test("tapping Back (touchstart/click) dismisses any open tooltip and suppresses synthetic hover/focus", () => {
 const { doc, b } = page();
 tooltip(b, "Back");
 // Show via keyboard first, then tap: tooltip must hide immediately.
 windowEvent("keydown", "Tab"); b.dispatchEvent(new Event("focus"));
 const tip = doc.getElementById("tooltip")!;
 expect(tip.hidden).toBe(false);
 windowEvent("touchstart");
 b.dispatchEvent(new Event("click"));
 expect(tip.hidden).toBe(true);
 // Synthetic mouse pointerenter or focus right after touch must not reopen it.
 b.dispatchEvent(Object.assign(new Event("pointerenter"), { pointerType: "mouse" }));
 b.dispatchEvent(new Event("focus"));
 expect(tip.hidden).toBe(true);
});

test("Android soft-keyboard Unidentified keydown does not enable focus tooltips on tap", () => {
 const { doc, b } = page();
 tooltip(b, "Back");
 windowEvent("pointerdown");
 windowEvent("keydown", "Unidentified");
 b.dispatchEvent(new Event("focus"));
 expect(doc.getElementById("tooltip")).toBeNull();
});

test("a hidden trigger never shows a tooltip", () => {
 const { doc, b } = page();
 tooltip(b, "Back");
 b.hidden = true;
 windowEvent("keydown", "Tab"); b.dispatchEvent(new Event("focus"));
 expect(doc.getElementById("tooltip")).toBeNull();
});
