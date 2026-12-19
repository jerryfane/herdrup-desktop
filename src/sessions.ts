// The agent list's extras around the plain rows: the session pills under the
// search field (herdrup App/SessionPills.swift), the needs-you pill pinned
// under the top bar (App/NeedsYouPill.swift) and the card's markers, age and
// account line (App/HerdrApp.swift card() and rowMarkers()).
import { Desk, events, type Row, type SessionPill } from "./mygo";
import { initialHibernationState, sleepingStatusLabel } from "./hibernation";
import { accountLabel, needsYouText, timeInState, waitingOutOfSight } from "./listExtras";
import { motionMode, reconcileChildren, setPillVisible } from "./motion";
import { deskOffers, parts } from "./shellModel";

type SymbolFn = (name: string, size: number, weight: string) => Promise<HTMLElement>;

interface Host {
  symbol: SymbolFn;
  /** The roster's scroll view; session pills prepend directly inside it. */
  roster: HTMLElement;
  sidebar: HTMLElement;
  /** The agent's avatar at a size, without its badge. */
  face: (r: Row, size: number) => HTMLElement;
  /** The needs-you count of the board shown, live. */
  needsYou: () => number;
  rerender: () => void;
}

let host: Host;
let pills: SessionPill[] = [];
let accounts: Record<string, string> = {};
const pillsEl = document.createElement("div");
pillsEl.className = "session-pills";
pillsEl.hidden = true;
const sessionThumb = document.createElement("div");
sessionThumb.className = "session-thumb";
sessionThumb.setAttribute("aria-hidden", "true");
let thumbPlaced = false;
let pillsResizeObserver: ResizeObserver | null = null;
// herdrup literals that are no design token, so they are not in tokens.css:
// the count's ink Color(hex: 0x231603) (App/SessionPills.swift) and the
// needs-you pill's shadow, black at 0.45 (App/NeedsYouPill.swift).
pillsEl.style.setProperty("--session-count-ink", "#231603");
const needsYouEl = document.createElement("button");
needsYouEl.type = "button";
needsYouEl.className = "needs-you-pill";
needsYouEl.dataset.testid = "needs-you-pill";
needsYouEl.style.setProperty("--needs-you-shadow", "rgb(0 0 0 / 0.45)");
let waiting: Row[] = [];
let waitingBottom: number | null = null;
let waitingGeneration = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export async function initListExtras(h: Host) {
  host = h;
  h.roster.prepend(pillsEl);
  h.sidebar.append(needsYouEl);
  if (typeof ResizeObserver !== "undefined" && !pillsResizeObserver) {
    pillsResizeObserver = new ResizeObserver(() => placeSessionThumb(true));
    pillsResizeObserver.observe(pillsEl);
  }
  needsYouEl.addEventListener("click", () => h.roster.scrollTo({ top: 0, behavior: "smooth" }));
  h.roster.addEventListener("scroll", sight, { passive: true });
  events.sessionsChanged.on((p) => {
    pills = p;
    renderSessionPills();
  });
  events.accountsChanged.on((a) => {
    accounts = a;
    h.rerender();
  });
  // Session pills are the desktop's (herdr sessions listed over SSH); the agents' account labels
  // need the browser's accounts group (shellModel.ts).
  const [p, a] = await Promise.all([parts.sessionPills ? Desk.sessionPills() : [], deskOffers("accounts") ? Desk.accounts() : {}]);
  pills = p ?? [];
  accounts = a ?? {};
  renderSessionPills();
}

// ---- Session pills ----

function placeSessionThumb(snap = false) {
  const active = pillsEl.querySelector<HTMLButtonElement>(".session-pill.selected");
  if (!active || pillsEl.hidden || active.offsetWidth <= 0) {
    sessionThumb.hidden = true;
    return;
  }
  const instant = snap || !thumbPlaced || motionMode() !== "full";
  if (instant) sessionThumb.style.transition = "none";
  sessionThumb.hidden = false;
  sessionThumb.style.width = `${active.offsetWidth}px`;
  sessionThumb.style.height = `${active.offsetHeight}px`;
  sessionThumb.style.transform = `translate3d(${active.offsetLeft}px, 0, 0)`;
  if (instant) {
    void sessionThumb.offsetWidth;
    sessionThumb.style.transition = "";
  }
  thumbPlaced = true;
}

/** One pill per running session, shown only with two or more. Reuses existing buttons keyed by
 *  session name so polls preserve `:hover`, keyboard focus, and the sliding active thumb. */
export function renderSessionPills() {
  const show = pills.length >= 2;
  if (!show) {
    thumbPlaced = false;
    setPillVisible(pillsEl, false, { onHidden: () => { pillsEl.replaceChildren(); } });
    return;
  }
  const existing = new Map<string, HTMLButtonElement>();
  for (const node of pillsEl.querySelectorAll<HTMLButtonElement>(".session-pill[data-session]")) {
    if (node.dataset.session) existing.set(node.dataset.session, node);
  }
  const nextButtons: HTMLButtonElement[] = pills.map((p) => {
    let b = existing.get(p.name);
    if (!b) {
      b = el("button", "session-pill");
      b.type = "button";
      b.dataset.session = p.name;
      b.append(el("span", "name t-session-pill", p.name));
      b.addEventListener("click", () => {
        if (b!.dataset.selected !== "true") {
          void Desk.selectSession(b!.dataset.default === "true" ? "" : b!.dataset.session ?? "");
        }
      });
    }
    b.classList.toggle("selected", p.selected);
    b.dataset.selected = String(p.selected);
    b.dataset.default = String(p.default);
    b.setAttribute("aria-pressed", String(p.selected));
    const nameEl = b.querySelector<HTMLElement>(":scope > .name");
    if (nameEl && nameEl.textContent !== p.name) nameEl.textContent = p.name;
    const count = p.selected ? host.needsYou() : p.needsYou;
    const prevCountEl = b.querySelector<HTMLElement>(":scope > .count");
    if (count > 0) {
      if (prevCountEl) {
        if (prevCountEl.textContent !== String(count)) prevCountEl.textContent = String(count);
      } else {
        b.append(el("span", "count t-session-count", String(count)));
      }
    } else {
      prevCountEl?.remove();
    }
    b.title = count > 0 ? `${p.name}, ${count} need you` : p.name;
    return b;
  });
  reconcileChildren(pillsEl, [sessionThumb, ...nextButtons]);
  const wasHidden = Boolean(pillsEl.hidden);
  setPillVisible(pillsEl, true);
  placeSessionThumb(wasHidden);
}

// ---- The card's extras ----

/** rowMarkers: "no account", "stale", then sleeping state pill, after the name and star. */
export function rowMarkers(r: Row, nowUnixMs = Date.now()): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (r.noAccount) out.push(el("span", "marker no-account t-marker-pill", "no account"));
  if (r.stale) {
    const m = el("span", "marker stale t-marker-pill", "stale");
    m.title = "status not confirmed on the last poll";
    m.dataset.testid = "agent-row-stale-marker";
    out.push(m);
  }
  if (r.hibernated) {
    // The pill stays short ("Sleeping" / "Wake failed") so the row never truncates it; the
    // full "Sleeping · since <time>" is its tooltip and the ChatView header.
    const label = sleepingStatusLabel(
      initialHibernationState(r.hibernated, r.hibernatedSinceUnixMs, r.wakeError),
      new Date(nowUnixMs),
    ) ?? "Sleeping";
    const m = el("span", "marker sleeping t-marker-pill");
    m.dataset.testid = "agent-row-sleeping-marker";
    m.title = r.wakeError ? `Wake failed: ${r.wakeError}` : label;
    const dot = el("span", "marker-dot");
    dot.setAttribute("aria-hidden", "true");
    m.append(dot, el("span", "", r.wakeError ? "Wake failed" : "Sleeping"));
    out.push(m);
  }
  return out;
}

/** How long the agent has been in its state, at the end of the name line; while sleeping,
 *  how long it has slept (next to the "Sleeping" pill). */
export function rowAge(r: Row, nowUnixMs: number): HTMLElement | null {
  const age = timeInState(r.hibernated ? r.hibernatedSinceUnixMs : r.statusSinceUnixMs, nowUnixMs);
  return age === null ? null : el("span", "age t-row-age", age);
}

/** The account the agent runs on, under the preview; in died when herdr
 * no longer knows that account. */
export function accountLine(r: Row): HTMLElement | null {
  const label = accountLabel(r.account, accounts);
  return label === null ? null : el("div", "account t-account-label" + (r.noAccount ? " unresolved" : ""), label);
}

// ---- Needs-you pill ----

/** After each render: the needs-you rows (every one, those in closed folders
 * too; none while searching) and the bottom of their section in the roster's
 * content, null when it is not drawn. */
export async function updateNeedsYou(rows: Row[], sectionBottom: number | null) {
  const gen = ++waitingGeneration;
  waiting = rows;
  waitingBottom = sectionBottom;
  const n = rows.length;
  const parts: HTMLElement[] = [];
  const faces = el("span", "faces");
  for (const r of rows.slice(0, 3)) {
    const f = el("span", "face-ring");
    f.append(host.face(r, 32));
    faces.append(f);
  }
  if (n > 3) faces.append(el("span", "more t-needs-more", `+${n - 3}`));
  parts.push(faces);
  const only = n === 1 ? rows[0] : undefined;
  if (only) {
    const label = el("span", "label");
    label.append(el("span", "name t-pill-name", only.title));
    if (only.activity) label.append(el("span", "detail t-pill-detail", only.activity));
    parts.push(label);
  } else {
    parts.push(el("span", "label name t-pill-name", needsYouText(n)));
  }
  const chev = el("span", "chev");
  chev.append(await host.symbol(n === 1 ? "chevron.right" : "chevron.up", 12, "semibold"));
  parts.push(chev);
  if (gen !== waitingGeneration) return; // a newer update won
  needsYouEl.replaceChildren(...parts);
  needsYouEl.title = only ? `${only.title} needs you` : needsYouText(n);
  sight();
}

function sight() {
  const shows = waiting.length > 0 && waitingOutOfSight(host.roster.scrollTop, waitingBottom);
  needsYouEl.classList.toggle("shown", shows);
}
