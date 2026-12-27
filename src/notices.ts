import { Desk, type Access } from "./mygo";
import { motionMode, motionSeconds } from "./motion";
import { CLOSE_GLYPH } from "./overlay";
import { errorText } from "./errors";

/** The window's notices, the Topics switch's (agentActions.ts) and a browser asking to be approved
 *  (webAccess.ts), as a stack of toasts (showToast; components/overlays.css .toast): one region
 *  at the window's level, so no pane's hidden or inert state reaches them, as the minimised
 *  sidebar's would (#486). style.css .notices places it: over the sidebar's foot, above the tab
 *  bar, while the sidebar shows; across the window's bottom while the minimised sidebar's rail
 *  or a phone's page covers the sidebar, the detail ending above it. A landmark, "Notifications
 *  (F8)": F8 takes the focus to the newest toast (Radix Toast's hotkey).
 *
 *  Made with its measure: --foot-notice on the root follows the room the notices take, as the
 *  observer measures the region's content box, as they come, go and rewrap. The sidebar's lists
 *  end above them (style.css .roster, gram.css, settings.css, guest.css), and so does the detail
 *  where they cross the window's bottom (style.css). No notice sits in an unmeasured region. */
export function noticeRegion(): HTMLElement {
  let region = document.getElementById("notices");
  if (!region) {
    region = document.createElement("div");
    region.id = "notices"; region.className = "notices";
    region.setAttribute("role", "region"); region.setAttribute("aria-label", "Notifications (F8)");
    region.tabIndex = -1;
    document.body.append(region);
    new ResizeObserver(entries => {
      for (const { contentBoxSize: [box] } of entries) if (box) document.documentElement.style.setProperty("--foot-notice", `${box.blockSize}px`);
    }).observe(region);
    const stack = region;
    document.addEventListener("keydown", event => {
      if (event.key !== "F8") return;
      event.preventDefault();
      (stack.children[stack.children.length - 1] as HTMLElement | undefined ?? stack).focus();
    });
  }
  return region;
}

/** The status a toast's dot shows; working shows the busy ring. */
export type ToastTone = "working" | "waiting" | "done" | "died";

export interface ToastOptions {
  title: string;
  detail?: string;
  tone?: ToastTone | null;
  /** At most one action, as a text button. */
  action?: { label: string; run(): void };
  /** Milliseconds it shows unless hovered or focused; null keeps it until dismissed. */
  /** Keeps the notice until its owner dismisses it; no close button or Escape dismissal. */
  dismissible?: boolean;
  duration?: number | null;
  /** Says it at once (role alert) rather than politely (role status). */
  urgent?: boolean;
  className?: string;
}

export interface Toast {
  element: HTMLElement;
  dismiss(): void;
}

/** The auto-dismissing toasts shown at most; an older one goes as a newer comes. */
const MAX_TIMED = 3;
/** The auto-dismissing toasts shown, oldest first. */
const timedToasts: Toast[] = [];

/** A toast at the end of the stack (Radix Toast): role status (alert when urgent), read whole;
 * focusable, Esc dismissing the focused one unless dismissible is false; its time runs out
 * unless the pointer or focus is on it or the window is hidden, then starts again. */
export function showToast(o: ToastOptions): Toast {
  const region = noticeRegion();
  const toast = document.createElement("div");
  toast.className = `toast${o.className ? ` ${o.className}` : ""}`;
  toast.setAttribute("role", o.urgent ? "alert" : "status");
  toast.setAttribute("aria-atomic", "true");
  toast.tabIndex = 0;
  const mark = document.createElement("span");
  mark.setAttribute("aria-hidden", "true");
  if (o.tone === "working") mark.className = "ring-spinner";
  else { mark.className = "toast-dot"; if (o.tone) mark.dataset.tone = o.tone; }
  const body = document.createElement("div");
  body.className = "toast-body";
  const title = document.createElement("span");
  title.className = "toast-title"; title.textContent = o.title;
  body.append(title);
  if (o.detail) {
    const detail = document.createElement("span");
    detail.className = "toast-desc"; detail.textContent = o.detail;
    body.append(detail);
  }
  toast.append(mark, body);
  if (o.action) {
    // Its run says whether the toast goes (dismiss): some stay until what the action opens shows.
    const action = document.createElement("button");
    action.type = "button"; action.className = "button-text"; action.textContent = o.action.label;
    action.onclick = o.action.run;
    toast.append(action);
  }
  if (o.dismissible !== false) {
    const close = document.createElement("button");
    close.type = "button"; close.className = "icon-button toast-close";
    close.setAttribute("aria-label", "Dismiss");
    close.innerHTML = CLOSE_GLYPH;
    close.onclick = () => dismiss();
    toast.append(close);
  }

  const duration = o.duration === undefined ? 5000 : o.duration;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let left = duration ?? 0, since = 0, hovered = false, focused = false;
  const pause = () => { if (timer === undefined) return; clearTimeout(timer); timer = undefined; left -= Date.now() - since; };
  const resume = () => {
    if (duration === null || timer !== undefined || hovered || focused || document.visibilityState === "hidden" || !toast.isConnected) return;
    since = Date.now(); timer = setTimeout(dismiss, Math.max(left, 0));
  };
  const onVisibility = () => { if (document.visibilityState === "hidden") pause(); else resume(); };
  let dismissing = false;
  function dismiss() {
    if (dismissing || !toast.isConnected) return;
    dismissing = true;
    pause();
    document.removeEventListener("visibilitychange", onVisibility);
    const at = timedToasts.indexOf(handle);
    if (at >= 0) timedToasts.splice(at, 1);
    const holding = toast.contains(document.activeElement);
    if (holding) region.focus();
    const ms = motionMode() === "still" ? 0 : Math.round(motionSeconds("quick") * 1000);
    if (ms <= 0 || typeof toast.animate !== "function") {
      toast.remove();
      return;
    }
    toast.inert = true;
    toast.setAttribute("aria-hidden", "true");
    const h = toast.getBoundingClientRect().height;
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(toast) : null;
    const mb = cs ? parseFloat(cs.marginBottom) || 0 : 0;
    const pt = cs ? parseFloat(cs.paddingTop) || 0 : 0;
    const pb = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
    toast.style.overflow = "hidden";
    toast.style.boxSizing = "border-box";
    let removed = false;
    const finish = () => { if (removed) return; removed = true; clearTimeout(fallback); toast.remove(); };
    const fallback = setTimeout(finish, ms + 80);
    const anim = toast.animate(
      [
        { opacity: 1, height: `${h}px`, paddingTop: `${pt}px`, paddingBottom: `${pb}px`, marginBottom: `${mb}px`, transform: "translateY(0)" },
        { opacity: 0, height: "0px", paddingTop: "0px", paddingBottom: "0px", marginBottom: "0px", transform: "translateY(4px)" },
      ],
      { duration: ms, easing: "ease-out", fill: "forwards" },
    );
    void anim.finished.then(finish, finish);
  }
  const handle: Toast = { element: toast, dismiss };
  if (duration !== null) {
    timedToasts.push(handle);
    toast.addEventListener("pointerenter", () => { hovered = true; pause(); });
    toast.addEventListener("pointerleave", () => { hovered = false; resume(); });
    toast.addEventListener("focusin", () => { focused = true; pause(); });
    toast.addEventListener("focusout", () => { focused = false; resume(); });
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (o.dismissible !== false) {
    toast.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); dismiss(); }
    });
  }

  region.append(toast);
  resume();
  // The oldest timed toasts give way to the newest.
  for (const old of timedToasts.slice(0, Math.max(0, timedToasts.length - MAX_TIMED))) old.dismiss();
  return handle;
}

/** Opens url in the browser; a toast says why when it did not open. For links with no error line
 *  of their own. */
export function openLink(url: string): void {
  void Desk.openExternalURL(url).catch(error => { showToast({ title: errorText(error), tone: "died", urgent: true }); });
}

/** What a bound grant's account write says (Access.accountShare, #596). Only "confirmed" says the
 *  share is in the account; "queued" says it goes with the next sync; "refused", the problem as
 *  the desk words it. A plain share, or one bound with no write known (accountBound alone says only
 *  that herdr bound it), says nothing of the account: null. */
export function accountShareWords(access: Pick<Access, "accountShare" | "accountShareProblem">): string | null {
  switch (access.accountShare) {
    case "confirmed": return "Added to your HerdrUp account.";
    case "queued": return "Adding to your HerdrUp account at the next sync.";
    case "refused": return access.accountShareProblem || null;
    default: return null;
  }
}

/** The words after a share went into the HerdrUp account (frame com-g3). */
export const accountShareNotice = (agentName: string) => `${agentName} is in your HerdrUp account.`;
/** What to do next, for someone who has HerdrUp only here. */
export const ACCOUNT_SHARE_NEXT = "Also on your phone or another computer: download HerdrUp and sign in with the same account.";
/** The site's first page: the App Store and the Mac, Windows and Linux downloads. */
export const DOWNLOAD_URL = "https://herdrup.app/";

let accountNotice: Toast | null = null;
/** After an accept its account took (Access.accountShare "confirmed"; accountBound alone isn't
 *  that): a toast among the window's notices, until dismissed. A second accept replaces the
 *  first's. */
export function showAccountShareNotice(agentName: string): HTMLElement {
  return showAccountNotice(accountShareNotice(agentName), "done", {
    detail: ACCOUNT_SHARE_NEXT,
    action: { label: "Download HerdrUp", run: () => openLink(DOWNLOAD_URL) },
  });
}

/** The account notice with words of its own: browser accepts can still be
 * pending or refused, so only a confirmed account write gets a success tone. */
export function showAccountNotice(words: string, tone: "done" | null = "done", more: Pick<ToastOptions, "detail" | "action"> = {}): HTMLElement {
  accountNotice?.dismiss();
  accountNotice = showToast({ title: words, tone, duration: null, className: "account-share-notice", ...more });
  return accountNotice.element;
}
