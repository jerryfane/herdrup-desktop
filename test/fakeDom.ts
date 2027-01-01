// A fake document for tests that draw real page code (Bun has no DOM): the approve sheet's rows,
// code field and sheet (webAccessModel.test.ts), the web owner's menus and agent sheets
// (webAgentActions.test.ts), the host home's parts and notice in the browser, and its sign-in
// (webOwnerScreen.test.ts), and the agent's page with an open topic (topicChatPage.test.ts). It
// behaves as a browser's does only where that code depends on it.

/** What a listener stopped of an event being propagated (FakeElement.dispatchEvent). */
const stops = new WeakMap<Event, { stopped: boolean; immediate: boolean }>();

/** An event target that keeps the listeners it holds, to see a press stop being followed. A
 *  listener added with a signal goes when it aborts, and isn't added once it has. It also runs its
 *  listeners for an event dispatched at an element inside it (relay), as a browser's capture and
 *  bubble phases do: a capture listener on the window sees an element's blur. */
export class Listened extends EventTarget {
 readonly held = new Map<string, Set<unknown>>();
 /** The listeners by type, with their phase (capture) and once, for relay. */
 private readonly phased = new Map<string, { listener: EventListenerOrEventListenerObject; capture: boolean; once: boolean }[]>();
 count(type: string) { return this.held.get(type)?.size ?? 0; }
 /** Every listener held, of any type. */
 total() { return [...this.held.values()].reduce((n, s) => n + s.size, 0); }
 override addEventListener(type: string, l: EventListenerOrEventListenerObject | null, o?: AddEventListenerOptions | boolean) {
  const signal = typeof o === "object" ? o.signal : undefined;
  if (signal?.aborted) return;
  if (!this.held.has(type)) this.held.set(type, new Set());
  this.held.get(type)!.add(l);
  const capture = typeof o === "boolean" ? o : !!o?.capture;
  if (l) {
   const listeners = this.phased.get(type) ?? [];
   this.phased.set(type, listeners);
   if (!listeners.some(h => h.listener === l && h.capture === capture)) listeners.push({ listener: l, capture, once: typeof o === "object" && !!o.once });
  }
  signal?.addEventListener("abort", () => this.removeEventListener(type, l, { capture }), { once: true });
  super.addEventListener(type, l, o);
 }
 override removeEventListener(type: string, l: EventListenerOrEventListenerObject | null, o?: EventListenerOptions | boolean) {
  this.held.get(type)?.delete(l);
  const capture = typeof o === "boolean" ? o : !!o?.capture;
  const listeners = this.phased.get(type);
  const at = listeners?.findIndex(h => h.listener === l && h.capture === capture) ?? -1;
  if (at >= 0) listeners!.splice(at, 1);
  super.removeEventListener(type, l, o);
 }
 /** Runs the listeners of one phase (capture, else bubble) for an event at an element inside this
  *  target, with this target as the event's currentTarget. */
 relay(e: Event, capture: boolean) {
  Object.defineProperty(e, "currentTarget", { value: this, configurable: true });
  for (const h of [...this.phased.get(e.type) ?? []]) {
   if (stops.get(e)?.immediate) break;
   if (h.capture !== capture) continue;
   if (h.once) this.removeEventListener(e.type, h.listener, { capture });
   if (typeof h.listener === "function") h.listener.call(this, e); else h.listener.handleEvent(e);
  }
 }
}

/** The document: its body, the element with focus, visibility, and its window (defaultView). */
export class FakeDocument extends Listened {
 readonly body: FakeElement;
 readonly defaultView = new Listened();
 activeElement: FakeElement | null = null;
 /** The elements scrolled into view (scrollIntoView), oldest first, with the block asked for. */
 readonly scrolled: { node: FakeElement; block?: ScrollLogicalPosition }[] = [];
 visibilityState = "visible";
 /** The root element (getComputedStyle reads its custom properties: none here). */
 readonly documentElement: FakeElement;
 constructor() { super(); this.body = new FakeElement("body", this); this.documentElement = new FakeElement("html", this); }
 createElement(tag: string) { return new FakeElement(tag, this); }
 createElementNS(_space: string, tag: string) { return this.createElement(tag); }
 /** A text node: an element of tag "#text" holding the text. */
 createTextNode(text: string) { const node = new FakeElement("#text", this); node.textContent = text; return node; }
 getElementById(id: string) { return this.body.all().find(n => n.id === id) ?? null; }
 querySelector(selector: string) { return this.body.matches(selector) ? this.body : this.body.querySelector(selector); }
 /** What fits a selector matches() reads, among what is on the page. */
 querySelectorAll(selector: string) { return this.body.all().filter(n => n.matches(selector)); }
 /** The element under a point: the one a test points at (a file dropped there, say). */
 pointed: FakeElement | null = null;
 elementFromPoint(_x: number, _y: number) { return this.pointed; }
 /** A range over nothing laid out: it has no line boxes. */
 createRange() { return { selectNodeContents() {}, getClientRects: () => [] }; }
}

/** The DOM the page code uses, behaving as a browser's does where that code depends on it: events
 *  reach listeners and on* handlers; click() does nothing on a disabled or hidden control and ticks
 *  a radio (unticking the rest of its group) or checkbox, a click on a label activates its
 *  control (for/id, or the one inside it), and a click on a submit button submits its form;
 *  focus() needs an enabled element in the document; showModal() needs a dialog in the document
 *  that isn't open, and moves the focus into it (the dialog itself here: its focusing steps' last
 *  resort); close() fires "close". Text appended to an element adds to its textContent;
 *  text() is the element's text with all it holds. Layout sizes are plain fields a test sets;
 *  inserted counts the times the element was put into a parent (a detach and re-attach counts
 *  again: a browser restarts its animations then). */
export class FakeElement extends Listened {
 className = ""; textContent = ""; hidden = false; disabled = false; type = ""; name = ""; value = ""; id = ""; htmlFor = ""; checked = false;
 inputMode = ""; autocomplete = ""; maxLength = -1; selectionStart = 0; selectionEnd = 0; open = false;
 innerHTML = ""; title = ""; src = ""; alt = ""; href = ""; target = ""; rel = ""; readOnly = false; placeholder = ""; rows = 0;
 clientWidth = 0; clientHeight = 0; offsetWidth = 0; offsetHeight = 0; scrollHeight = 0; scrollTop = 0;
 inserted = 0;
 /** Set by the page where it gives an element a tab stop (none by default). */
 tabIndex?: number;
 /** In an inert subtree when it or what holds it is (as HTMLElement.inert reflects the attribute). */
 inert = false;
 onclick: ((e: Event) => void) | null = null; onchange: ((e: Event) => void) | null = null; oninput: ((e: Event) => void) | null = null;
 onsubmit: ((e: Event) => void) | null = null;
 parent: FakeElement | null = null;
 readonly children: FakeElement[] = [];
 readonly attributes = new Map<string, string>();
 readonly classList = {
  add: (...names: string[]) => {
   const set = new Set(this.className.split(/\s+/).filter(Boolean));
   for (const n of names) if (n) set.add(n);
   this.className = [...set].join(" ");
  },
  remove: (...names: string[]) => {
   const set = new Set(this.className.split(/\s+/).filter(Boolean));
   for (const n of names) set.delete(n);
   this.className = [...set].join(" ");
  },
  toggle: (name: string, force?: boolean) => {
   const has = this.className.split(/\s+/).filter(Boolean).includes(name);
   const next = force ?? !has;
   if (next) this.classList.add(name);
   else this.classList.remove(name);
   return next;
  },
  contains: (name: string) => this.className.split(/\s+/).includes(name),
 };
 /** Inline style: properties set directly or with setProperty (custom properties too). */
 readonly style: Record<string, string> = Object.defineProperty({}, "setProperty", { value(this: Record<string, string>, name: string, value: string) { this[name] = value; } });
 readonly dataset: Record<string, string> = {};
 get isConnected() { return this.connected(); }
 /** The pointers captured on this element, in order, and the ones it holds now (a release, a
 *  pointerup or a pointercancel lets go, as a browser's implicit release does). */
 readonly captured: number[] = [];
 readonly holding = new Set<number>();
 constructor(readonly tagName: string, readonly ownerDocument: FakeDocument) { super(); }
 setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
 getAttribute(name: string) { return this.attributes.get(name) ?? null; }
 removeAttribute(name: string) { this.attributes.delete(name); }
 append(...nodes: (FakeElement | string)[]) {
  for (const n of nodes) {
   if (typeof n === "string") { this.textContent += n; continue; }
   n.remove(); n.parent = this; this.children.push(n); n.inserted++;
  }
 }
 appendChild(n: FakeElement) { this.append(n); return n; }
 prepend(...nodes: FakeElement[]) {
  for (const n of nodes.toReversed()) { n.remove(); n.parent = this; this.children.unshift(n); n.inserted++; }
 }
 /** node before ref (at the end for null), moved from where it was. */
 insertBefore(node: FakeElement, ref: FakeElement | null) {
  node.remove();
  const at = ref === null ? -1 : this.children.indexOf(ref);
  if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
  node.parent = this; node.inserted++;
  return node;
 }
 /** nodes right after this one in its parent, in order, moved from where they were. */
 before(...nodes: FakeElement[]) { for (const n of nodes) this.parent?.insertBefore(n, this); }
 after(...nodes: FakeElement[]) {
  const parent = this.parent;
  if (parent === null) return;
  let ref = this.nextSibling;
  for (const n of nodes) { if (n === ref) { ref = n.nextSibling; continue; } parent.insertBefore(n, ref); }
 }
 /** This one swapped for node in its parent. */
 replaceWith(node: FakeElement) { const parent = this.parent; if (!parent) return; parent.insertBefore(node, this); this.remove(); }
 /** The children (no text nodes here: text is the element's textContent). */
 get childNodes(): FakeElement[] { return [...this.children]; }
 get nodeType(): number { return this.tagName === "#text" ? 3 : 1; }
 get data(): string { return this.textContent; }
 get firstChild(): FakeElement | null { return this.children[0] ?? null; }
 get firstElementChild(): FakeElement | null { return this.children.find(c => c.tagName !== "#text") ?? null; }
 get childElementCount(): number { return this.children.filter(c => c.tagName !== "#text").length; }
 get nextSibling(): FakeElement | null { const siblings = this.parent?.children; return siblings?.[siblings.indexOf(this) + 1] ?? null; }
 get nextElementSibling(): FakeElement | null {
  const siblings = this.parent?.children;
  if (!siblings) return null;
  for (let i = siblings.indexOf(this) + 1; i < siblings.length; i++) {
   if (siblings[i]!.tagName !== "#text") return siblings[i]!;
  }
  return null;
 }
 get parentElement(): FakeElement | null { return this.parent; }
 get parentNode(): FakeElement | null { return this.parent; }
 removeChild(n: FakeElement) { if (n.parent === this) n.remove(); return n; }
 select() {}
 replaceChildren(...nodes: (FakeElement | string)[]) {
  for (const c of [...this.children]) c.remove();
  this.textContent = "";
  this.append(...nodes);
 }
 remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
 all(): FakeElement[] { return [this, ...this.children.flatMap(c => c.all())]; }
 contains(n: unknown): boolean { return this.all().includes(n as FakeElement); }
 text(): string { return this.all().map(n => n.textContent).join(""); }
 /** The first element inside matching a tag and classes ("div", ".a.b", "div.a"), with at most
  *  one attribute: a data-id (`[data-id="…"]`, as a chat finds its kept row, or
  *  `.row[data-id="…"]`), a tabindex (`.row[tabindex="0"]`), or any other attribute set; null for
  *  any other selector. */
 querySelector(selector: string): FakeElement | null {
  return this.all().find(n => n !== this && n.matches(selector)) ?? null;
 }
 /** Whether it fits a selector querySelector / querySelectorAll reads; false for any other.
  *  Supports tag, classes, and one optional attribute (`[attr]` presence or `[attr="value"]`,
  *  reading `dataset` for `data-*` attributes and `tabIndex` for `tabindex`). */
 matches(selector: string): boolean {
  if (!selector) return false;
  const m = /^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="(.*)")?\])?$/i.exec(selector);
  if (!m) return false;
  const [, tag, classes, attr, value] = m;
  if (tag && this.tagName !== tag) return false;
  if (!classes!.split(".").filter(Boolean).every(c => this.className.split(" ").includes(c))) return false;
  if (attr === undefined) return true;
  const dataKey = attr.startsWith("data-") ? attr.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) : null;
  const held = dataKey && dataKey in this.dataset
   ? this.dataset[dataKey]
   : attr === "tabindex"
    ? this.tabIndex?.toString()
    : attr === "open" && this.open
    ? ""
    : this.getAttribute(attr) ?? undefined;
  return value === undefined ? held !== undefined : held === value;
 }
 /** Matches tag names ("button", "details") and attribute-qualified selectors
  *  (".chat-ci-outcome[data-started]", "[data-started]") via matches(). */
 querySelectorAll(selector: string) {
  return this.all().filter(n => n !== this && (n.tagName === selector || (selector.includes("[") && n.matches(selector))));
 }
 /** The nearest of it and what holds it with a tag, open when the selector asks ("form",
  *  "dialog[open]"); null for any other selector. */
 closest(selector: string): FakeElement | null {
  const m = /^([a-z0-9]+)(\[open\])?$/i.exec(selector);
  if (!m) return null;
  for (let n: FakeElement | null = this; n; n = n.parent) if (n.tagName === m[1] && (!m[2] || n.open)) return n;
  return null;
 }
 /** Drawn: neither it nor anything it sits in is hidden. */
 shown(): boolean { return !this.hidden && (this.parent?.shown() ?? true); }
 connected(): boolean { return this === this.ownerDocument.body || (this.parent?.connected() ?? false); }
 /** An event at this element, propagated as a browser's is: the capture phase from the window (when
  *  in the document) down to its parent, its own listeners and on* handler, then, for an event that
  *  bubbles, the bubble phase back up. A listener's stopPropagation ends it there. */
 override dispatchEvent(e: Event): boolean {
  const path: Listened[] = [];
  for (let n = this.parent; n; n = n.parent) path.push(n);
  if (this.connected()) path.push(this.ownerDocument, this.ownerDocument.defaultView);
  const stop = { stopped: false, immediate: false };
  stops.set(e, stop);
  const stopPropagation = e.stopPropagation.bind(e), stopImmediate = e.stopImmediatePropagation.bind(e);
  e.stopPropagation = () => { stop.stopped = true; stopPropagation(); };
  e.stopImmediatePropagation = () => { stop.stopped = stop.immediate = true; stopImmediate(); };
  // A test may have set the target already (a delegated listener's): it stays.
  if (!Object.hasOwn(e, "target")) Object.defineProperty(e, "target", { value: this, configurable: true });
  for (const n of path.toReversed()) { if (stop.stopped) break; n.relay(e, true); }
  Reflect.deleteProperty(e, "currentTarget");
  if (!stop.stopped) {
   super.dispatchEvent(e);
   if (!stop.immediate) this.handler(e);
  }
  if (e.bubbles) for (const n of path) { if (stop.stopped) break; n.relay(e, false); }
  Reflect.deleteProperty(e, "currentTarget");
  if (e.type === "pointerup" || e.type === "pointercancel") this.holding.delete((e as PointerEvent).pointerId);
  return !e.defaultPrevented;
 }
 /** The bubble phase here runs the on* handler too, as a browser's does. */
 override relay(e: Event, capture: boolean) {
  super.relay(e, capture);
  if (!capture && !stops.get(e)?.immediate) this.handler(e);
 }
 private handler(e: Event) {
  ({ click: this.onclick, change: this.onchange, input: this.oninput, submit: this.onsubmit } as Record<string, ((e: Event) => void) | null>)[e.type]?.call(this, e);
 }
 click(): void {
  if (this.disabled || !this.shown()) return;
  const ticks = this.type === "checkbox" || (this.type === "radio" && !this.checked);
  if (ticks && this.type === "radio") for (const r of this.ownerDocument.body.all()) if (r.type === "radio" && r.name === this.name) r.checked = false;
  if (ticks) this.checked = this.type === "radio" || !this.checked;
  this.dispatchEvent(new Event("click"));
  if (ticks) this.dispatchEvent(new Event("change"));
  if (this.tagName === "label") this.control()?.click();
  if (this.tagName === "button" && this.type === "submit") this.closest("form")?.dispatchEvent(new Event("submit", { cancelable: true }));
 }
 /** A label's control: the element in the document whose id is its for, else the input inside it. */
 control(): FakeElement | undefined {
  if (this.htmlFor) return this.connected() ? this.ownerDocument.body.all().find(n => n.id === this.htmlFor) : undefined;
  return this.all().find(n => n.tagName === "input");
 }
 /** A control's labels: the labels in the document whose control it is (for/id, or holding it). */
 get labels(): FakeElement[] {
  return this.connected() ? this.ownerDocument.body.all().filter(n => n.tagName === "label" && n.control() === this) : [];
 }
 focus(): void { if (!this.disabled && this.connected()) this.ownerDocument.activeElement = this; }
 blur(): void {
  if (this.ownerDocument.activeElement !== this) return;
  this.ownerDocument.activeElement = this.ownerDocument.body;
  this.dispatchEvent(new Event("blur"));
 }
 setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
 getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 100, height: 100 }; }
 scrollIntoView(o?: ScrollIntoViewOptions) { this.ownerDocument.scrolled.push({ node: this, block: o?.block }); }
 /** One box while drawn in the document, none otherwise (a browser's for an element not rendered). */
 getClientRects() { return this.connected() && this.shown() ? [this.getBoundingClientRect()] : []; }
 /** An animation that ends at once: what it animated stays as drawn. */
 animate() { return { cancel() {}, finish() {}, finished: Promise.resolve(), onfinish: null }; }
 setPointerCapture(id: number) { this.captured.push(id); this.holding.add(id); }
 hasPointerCapture(id: number) { return this.holding.has(id); }
 releasePointerCapture(id: number) { this.holding.delete(id); }
 showModal(): void {
  if (this.open || !this.connected()) throw new Error("InvalidStateError: showModal on a dialog that's open or not in the document");
  this.open = true;
  this.ownerDocument.activeElement = this;
 }
 close(): void { if (!this.open) return; this.open = false; this.dispatchEvent(new Event("close")); }
 pause(): void {}
 load(): void {}
}
