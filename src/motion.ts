/**
 * herdrup's SwiftUI animations as CSS: each named motion is a duration and an easing.
 *
 * SwiftUI's `.spring(response:dampingFraction:)` and `.smooth(duration:)` (a spring with no
 * bounce whose response is the duration) are a damped harmonic oscillator. Their curve is
 * sampled here into CSS `linear()` stops, and the duration is the time the spring takes to
 * settle within 0.1 % of its target, so a CSS transition draws the same motion. Plain eases
 * (`.easeOut(duration:)`) map to CSS's own curves.
 *
 * The values are set on :root at start (main.ts) as `--motion-<name>-duration` and
 * `--motion-<name>-ease`. Under `prefers-reduced-motion: reduce` every duration is 0, as
 * herdrup passes a nil animation (or an opacity-only fade) when Reduce Motion is on. The
 * opacity-only fade is `--motion-fade-duration` (SPEC.fade), which Reduce Motion keeps.
 */

export interface Motion { duration: number; ease: string }

/** The spring's progress at `t` seconds, 0 to 1 (overshooting when underdamped). */
export function springAt(t: number, response: number, damping: number): number {
  const w = (2 * Math.PI) / response;
  if (damping >= 1) return 1 - Math.exp(-w * t) * (1 + w * t);
  const wd = w * Math.sqrt(1 - damping * damping);
  return 1 - Math.exp(-damping * w * t) * (Math.cos(wd * t) + ((damping * w) / wd) * Math.sin(wd * t));
}

/** Seconds until the spring stays within `tolerance` of its target. */
export function springSettle(response: number, damping: number, tolerance = 0.001): number {
  const step = 0.001;
  let last = 0;
  for (let t = 0; t < 10; t += step) if (Math.abs(1 - springAt(t, response, damping)) > tolerance) last = t;
  return last + step;
}

export function spring(response: number, damping: number, samples = 40): Motion {
  const duration = springSettle(response, damping);
  const stops: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const v = i === samples ? 1 : springAt((duration * i) / samples, response, damping);
    stops.push(String(Math.round(v * 10000) / 10000));
  }
  return { duration, ease: `linear(${stops.join(", ")})` };
}

/** `.smooth(duration:)`: no bounce, response = duration. */
export const smooth = (duration: number) => spring(duration, 1);
export const eased = (duration: number, ease: string): Motion => ({ duration, ease });

/** Every motion the desktop draws, by name, each citing herdrup 9845ecf. */
export const MOTIONS: Record<string, Motion> = {
  // HerdrApp.swift 637: the machine's home replacing the connect screen.
  home: smooth(0.35),
  // HerdrApp.swift 2837: the selected tab's pill slides between tabs. The split view's own
  // column animation (~0.3 s, toggleSidebar) uses the same smooth curve.
  tab: smooth(0.3),
  sidebar: smooth(0.3),
  // HerdrApp.swift 3160-3179: an agent's page fades in and slides 40 pt from the right.
  page: eased(0.26, "ease-out"),
  // NeedsYouPill.swift 95.
  pill: spring(0.32, 0.86),
  // AgentFolderViews.swift 222: folder and row motion.
  folder: spring(0.3, 0.86),
  // ComposerView.swift 314-315: the field growing a line; the composer rearranging.
  grow: spring(0.34, 0.86),
  rearrange: spring(0.38, 0.8),
  // ChatView.swift 1051/1116 disclosures, Gram's Saved toggle (GramView.swift 751), the
  // terminal's jump and history capsules (HerdrApp.swift 5944-5952).
  quick: eased(0.15, "ease-in-out"),
  // CopyForAgentButton.swift 40: the setup guides' copy card swapping to "Copied".
  copied: eased(0.15, "ease-out"),
  // GramCards.swift 282 (Read more); CopyForAgentButton.swift 43; the host row's release
  // (HerdrApp.swift 770).
  settle: eased(0.2, "ease-out"),
  // ConversationColumn.swift 213: the column's resize handles appearing.
  handle: eased(0.12, "ease-out"),
  // ChatScrollPosition.swift 54: the chat jump button's glide to the tail,
  // UIView.animate(withDuration: 0.3, options: .curveEaseOut). Drawn by glideChatToLatest
  // (interaction.ts) a frame at a time along easeOut, as scrollTop has no CSS transition.
  glide: eased(0.3, "ease-out"),
};

/** Sending a prompt and opening/closing a folder: the shared spec both apps follow (owner,
 *  2026-11-03; herdr-round5-20261029/motion-spec-send-folders.md). iOS draws the listed
 *  springs; the desktop these curves. Drawn with the Web Animations API (sendMotion,
 *  interaction.ts; folderMotion, main.ts) since Reduce Motion fades rather than skips. */
export const SPEC = {
  // The send button's press: 1 → 0.88 in 60 ms ease-out, back to 1 by 160 ms.
  press: { duration: 160, down: 60 / 160 },
  // The outgoing bubble entering, and the scroll to the tail with it.
  bubble: { duration: 300, ease: "cubic-bezier(0.2, 0.9, 0.25, 1)", bezier: [0.2, 0.9, 0.25, 1] as const },
  // An agent's message, an answer's block or word coming in, each after the one before it.
  arrive: { duration: 320, ease: "cubic-bezier(0.2, 0.9, 0.25, 1)", stagger: 55 },
  // The status board growing out of its line, its sections after it; and going back.
  boardOpen: { duration: 380, ease: "cubic-bezier(0.2, 0.8, 0.2, 1)", stagger: 35 },
  boardClose: { duration: 180, ease: "cubic-bezier(0.4, 0, 0.2, 1)" },
  // An agent's message opening to its whole text ("Show more"), and folding again.
  unfold: { duration: 340, ease: "cubic-bezier(0.32, 0.72, 0, 1)" },
  fold: { duration: 220, ease: "cubic-bezier(0.4, 0, 0.2, 1)" },
  // The bubble's receipt changing.
  receipt: { duration: 150 },
  chevron: { duration: 200, ease: "ease-in-out" },
  folderOpen: { duration: 260, ease: "cubic-bezier(0.2, 0.8, 0.2, 1)", stagger: 18, staggered: 6, rise: 6 },
  folderClose: { duration: 200, ease: "cubic-bezier(0.4, 0, 0.2, 1)" },
  // Reduce Motion: cross-fades only.
  fade: { duration: 120 },
};

/** How motion draws now: "still" in reference captures (html.holds-still), "reduced" under
 *  prefers-reduced-motion, else "full". */
export function motionMode(): "full" | "reduced" | "still" {
  if (typeof document !== "undefined" && document.documentElement?.classList?.contains?.("holds-still")) return "still";
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full";
}

/** CSS cubic-bezier(x1, y1, x2, y2) as a function of time fraction `x` (0 to 1), for motion
 *  drawn a frame at a time. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (x: number) => number {
  const at = (t: number, a: number, b: number) => 3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t;
  return x => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1, t = x;
    for (let i = 0; i < 40; i++) {
      t = (lo + hi) / 2;
      if (at(t, x1, x2) < x) lo = t; else hi = t;
    }
    return at(t, y1, y2);
  };
}

/** Sets every motion's CSS variables on `root`, and the cross-fade that stands in for them
 *  under Reduce Motion (`--motion-fade-duration`, never 0). */
export function applyMotions(root: HTMLElement, reduce: boolean) {
  for (const [name, m] of Object.entries(MOTIONS)) {
    root.style.setProperty(`--motion-${name}-duration`, reduce ? "0s" : `${Math.round(m.duration * 1000)}ms`);
    root.style.setProperty(`--motion-${name}-ease`, m.ease);
  }
  root.style.setProperty("--motion-fade-duration", `${SPEC.fade.duration}ms`);
}

/** A motion's current duration in seconds (0 under Reduce Motion or before applyMotions). */
export function motionSeconds(name: string): number {
  if (typeof getComputedStyle !== "function" || typeof document === "undefined") return 0;
  const value = getComputedStyle(document.documentElement).getPropertyValue(`--motion-${name}-duration`).trim();
  return value.endsWith("ms") ? parseFloat(value) / 1000 : parseFloat(value) || 0;
}

/** How long (ms) to keep the class that runs motion `name`: its duration, or under Reduce
 *  Motion, where it is 0 s, the cross-fade that stands in for it (style.css), plus a frame's
 *  slack so the class outlives the animation. */
export function motionHoldMs(name: string): number {
  const ms = motionSeconds(name) * 1000;
  return Math.round(motionMode() === "reduced" ? Math.max(ms, SPEC.fade.duration) : ms) + 50;
}

/** CSS `ease-out`, UIKit's `.curveEaseOut`: cubic-bezier(0, 0, 0.58, 1), the progress at time
 *  fraction `x` (0 to 1). For motion drawn frame by frame, where no CSS curve applies. */
export function easeOut(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // x(t) = 3(1-t)t²·0.58 + t³ rises monotonically, so bisect for the t that gives x.
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 40; i++) {
    t = (lo + hi) / 2;
    if (3 * (1 - t) * t * t * 0.58 + t * t * t < x) lo = t; else hi = t;
  }
  return 3 * (1 - t) * t * t + t * t * t;
}

/** A scroll glide from `from` to a target that can move while it runs (the chat's glide to a
 *  row, interaction.ts glideChatToRow): the scroll position at time fraction `progress`. The
 *  glide keeps its eased share of the distance it started at from where the target is now,
 *  not where it was, so rows added above the target mid-glide (the chat's checkTop reveals
 *  earlier rows at the top and moves scrollTop by their height to keep its place) carry the
 *  glide with them instead of it ending at the target's old offset. */
export function glide(from: number, target: () => number, curve: (x: number) => number = easeOut): (progress: number) => number {
  const distance = target() - from;
  return progress => target() - distance * (1 - curve(progress));
}

/** Animates `el` from `from` px tall to the height it has now, as SwiftUI animates a view
 *  whose content grew or shrank inside `withAnimation`. */
export function animateHeight(el: HTMLElement, from: number, name: string) {
  if (motionMode() === "still") return;
  const seconds = motionSeconds(name);
  const to = el.getBoundingClientRect().height;
  if (!seconds || Math.abs(to - from) < 1) return;
  const s = el.style;
  s.height = `${from}px`; s.overflow = "hidden";
  void el.offsetHeight;
  s.transition = `height var(--motion-${name}-duration) var(--motion-${name}-ease)`;
  s.height = `${to}px`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = (event?: TransitionEvent) => {
    if (event && (event.target !== el || event.propertyName !== "height")) return;
    s.height = s.overflow = s.transition = "";
    el.removeEventListener("transitionend", done); clearTimeout(timer);
  };
  el.addEventListener("transitionend", done);
  timer = setTimeout(done, seconds * 1000 + 100);
}

const wiredDisclosures = new WeakSet<HTMLElement>();

function detailsForSummaryTarget(target: EventTarget | null): HTMLDetailsElement | null {
  const summary = (target as { closest?: (s: string) => Element | null } | null)?.closest?.("summary");
  const parent = summary?.parentElement;
  if (!parent) return null;
  if (typeof HTMLDetailsElement !== "undefined" && parent instanceof HTMLDetailsElement) return parent;
  return parent.tagName?.toLowerCase() === "details" ? (parent as unknown as HTMLDetailsElement) : null;
}

function isDetailsElement(target: EventTarget | null): target is HTMLDetailsElement {
  if (!target) return false;
  if (typeof HTMLDetailsElement !== "undefined" && target instanceof HTMLDetailsElement) return true;
  return (target as { tagName?: string }).tagName?.toLowerCase() === "details";
}

/** Every <details> under `root` opens and closes with ChatView's disclosure motion
 *  (`withAnimation(.easeInOut(duration: 0.15))`, ChatView.swift 1051/1116), except the ones that
 *  move themselves (agentMessages.ts agentFold). */
export function animateDisclosures(root: HTMLElement) {
  if (wiredDisclosures.has(root)) return;
  wiredDisclosures.add(root);
  const before = new WeakMap<HTMLDetailsElement, number>();
  const capture = (target: EventTarget | null) => {
    const details = detailsForSummaryTarget(target);
    if (details && details.dataset?.selfKept === undefined) before.set(details, details.getBoundingClientRect().height);
  };
  root.addEventListener("click", event => capture(event.target), true);
  root.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") capture(event.target);
  }, true);
  // toggle does not bubble; a capturing listener still sees it.
  root.addEventListener("toggle", event => {
    const details = event.target;
    if (!isDetailsElement(details) || !before.has(details)) return;
    animateHeight(details, before.get(details)!, "quick");
    before.delete(details);
  }, true);
}

const pillExit = new WeakMap<HTMLElement, { cancel: () => void }>();

/** Shows or hides a floating pill or sliding bar with smooth enter/exit via `data-shown`,
 *  keeping `hidden`, `inert`, and `aria-hidden` synced. Under `holds-still`, reduced 0s motion,
 *  or headless tests without CSS durations, hides synchronously so `.hidden` assertions stay exact. */
export function setPillVisible(el: HTMLElement, visible: boolean, opts?: { onHidden?: () => void }) {
  const pending = pillExit.get(el);
  if (pending) { pending.cancel(); pillExit.delete(el); }
  if (visible) {
    const wasHidden = el.hidden || el.dataset.shown !== "true";
    el.inert = false;
    el.removeAttribute("aria-hidden");
    if (wasHidden && motionMode() !== "still" && motionSeconds("quick") > 0) {
      el.dataset.shown = "false";
      el.hidden = false;
      void el.offsetHeight;
    } else {
      el.hidden = false;
    }
    el.dataset.shown = "true";
    return;
  }
  const ms = motionMode() === "still" ? 0 : Math.round(motionSeconds("quick") * 1000);
  const alreadyHidden = el.hidden && el.dataset.shown !== "true";
  el.dataset.shown = "false";
  el.inert = true;
  el.setAttribute("aria-hidden", "true");
  if (alreadyHidden || ms <= 0) {
    el.hidden = true;
    opts?.onHidden?.();
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    pillExit.delete(el);
    el.removeEventListener("transitionend", onEnd);
    clearTimeout(timer);
    el.hidden = true;
    opts?.onHidden?.();
  };
  const onEnd = (event: Event) => {
    const te = event as TransitionEvent;
    if (te.target !== el || (te.propertyName && te.propertyName !== "opacity" && te.propertyName !== "max-height")) return;
    finish();
  };
  const timer = setTimeout(finish, ms + 80);
  el.addEventListener("transitionend", onEnd);
  pillExit.set(el, {
    cancel: () => {
      done = true;
      el.removeEventListener("transitionend", onEnd);
      clearTimeout(timer);
    },
  });
}

/** Reconciles `parent`'s element children to match `next` in order WITHOUT detaching nodes that
 *  already stand in the right place (preserving CSS animation phase, `:hover`, and keyboard focus). */
export function reconcileChildren(parent: HTMLElement, next: readonly HTMLElement[]) {
  const keep = new Set(next);
  for (let child = parent.firstElementChild; child; ) {
    const after = child.nextElementSibling;
    if (!keep.has(child as HTMLElement)) child.remove();
    child = after;
  }
  for (let i = 0; i < next.length; i++) {
    const wanted = next[i]!;
    const current = parent.children[i] as HTMLElement | undefined;
    if (current !== wanted) parent.insertBefore(wanted, current ?? null);
  }
}

/** FLIP vertical reorder settle: animates elements whose `top` changed since `beforeTops` back
 *  from their prior Y offset to `translateY(0)`. Skips under reduced motion or `.holds-still`. */
export function applyFlip(
  items: Iterable<HTMLElement>,
  beforeTops: ReadonlyMap<string, number>,
  keyOf: (el: HTMLElement) => string | undefined,
  durationMs = Math.round((motionSeconds("pill") || 0.28) * 1000),
) {
  if (motionMode() !== "full" || durationMs <= 0) return;
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    const prevTop = beforeTops.get(key);
    if (prevTop === undefined) continue;
    const nextTop = item.getBoundingClientRect().top;
    const dy = prevTop - nextTop;
    if (Math.abs(dy) < 1) continue;
    item.animate?.(
      [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: durationMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }
}
