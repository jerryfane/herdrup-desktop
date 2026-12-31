// Touch has no right click: holding a finger still for half a second opens the same menu as
// right-clicking does on the desktop, as a long press does on iPhone (rover, gitmoot 456087:
// RoverOS runs herdrup on a phone). Every right-click menu listens for `contextmenu`, so the
// long press sends that event where the finger is. Only when a menu takes it (cancels the event)
// are the native long-press menu and the click that ends the touch dropped; elsewhere (a text
// field, a form) the hold keeps its native editing menu and the next click (herdrup #675 review).

const HOLD_MS = 500;
const SLOP_PX = 10;
/** A timer this late means the page was busy: the finger's end can still be on its way. */
const LATE_MS = 30;
const SETTLE_MS = 50;

export function enableLongPress(root: Document = document) {
  let timer = 0, startX = 0, startY = 0, startedAt = 0, target: Element | null = null, fired = false;
  const cancel = () => { clearTimeout(timer); timer = 0; target = null; };
  const open = () => {
    timer = 0;
    if (!target?.isConnected) return;
    // A menu that opens cancels the event; nothing listening leaves the touch to the system.
    fired = !target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: startX, clientY: startY, button: 2 }));
  };
  const openAfter = (ms: number) => {
    const due = performance.now() + ms;
    timer = window.setTimeout(() => {
      if (performance.now() - due > LATE_MS) openAfter(SETTLE_MS);
      else open();
    }, ms);
  };
  root.addEventListener("pointerdown", event => {
    fired = false;
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    cancel();
    target = event.target as Element | null; startX = event.clientX; startY = event.clientY; startedAt = event.timeStamp;
    openAfter(HOLD_MS);
  }, true);
  root.addEventListener("pointermove", event => {
    if (timer && Math.hypot(event.clientX - startX, event.clientY - startY) > SLOP_PX) cancel();
  }, true);
  root.addEventListener("pointerup", event => {
    if (!timer) return;
    // The page was too busy to open it in time, but the finger did hold.
    if (event.timeStamp - startedAt >= HOLD_MS) { clearTimeout(timer); open(); }
    else cancel();
  }, true);
  root.addEventListener("pointercancel", cancel, true);
  // The system's own long press must not open the menu a second time. It can also come before our
  // late timer: then the finger did hold, and there is nothing left to wait for.
  root.addEventListener("contextmenu", event => {
    if (!event.isTrusted) return;
    if (timer) { clearTimeout(timer); open(); }
    if (fired) { event.preventDefault(); event.stopPropagation(); }
  }, true);
  // A menu asked for with a key is not that long press.
  root.addEventListener("keydown", () => { fired = false; }, true);
  root.addEventListener("click", event => { if (fired) { fired = false; event.stopPropagation(); event.preventDefault(); } }, true);
}
