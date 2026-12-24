/** Zoom and pan for an image fitted inside a stage (the chat tools Preview). Coordinates are
 * relative to the stage centre; `tx`/`ty` move the image centre, `scale` 1 is "fit". */
export type ZoomView = { scale: number; tx: number; ty: number };

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
export const FIT: ZoomView = { scale: 1, tx: 0, ty: 0 };

type Size = { width: number; height: number };

/** Keeps the zoomed image covering the stage: no pan past an edge, centred when smaller. */
export function clampPan(view: ZoomView, fitted: Size, stage: Size): ZoomView {
 const limit = (image: number, room: number) => Math.max(0, (image * view.scale - room) / 2);
 const x = limit(fitted.width, stage.width), y = limit(fitted.height, stage.height);
 // `|| 0` turns -0 into 0, so a view back at fit equals FIT.
 return { scale: view.scale, tx: Math.min(x, Math.max(-x, view.tx)) || 0, ty: Math.min(y, Math.max(-y, view.ty)) || 0 };
}

/** How far an image zooms: MAX_ZOOM times its fitted size, or its natural size when that is larger
 * (a long page capture fits only a sliver wide). */
export function maxZoom(fitted: Size, natural: Size): number {
 return fitted.width > 0 ? Math.max(MAX_ZOOM, natural.width / fitted.width) : MAX_ZOOM;
}

/** Scales by `factor` around the stage point (px, py), so the pixel under it stays put. */
export function zoomAt(view: ZoomView, factor: number, px: number, py: number, fitted: Size, stage: Size, max = MAX_ZOOM): ZoomView {
 if (!Number.isFinite(factor) || factor <= 0) return view;
 const scale = Math.min(max, Math.max(MIN_ZOOM, view.scale * factor));
 const k = scale / view.scale;
 return clampPan({ scale, tx: px - (px - view.tx) * k, ty: py - (py - view.ty) * k }, fitted, stage);
}

export function panBy(view: ZoomView, dx: number, dy: number, fitted: Size, stage: Size): ZoomView {
 return clampPan({ scale: view.scale, tx: view.tx + dx, ty: view.ty + dy }, fitted, stage);
}

/** Normalizes wheel deltaY across pixel/line/page modes and clamps per-event step so a mouse
 *  wheel notch (often ~100 px) zooms smoothly instead of jumping ~2.7x per click. */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
 if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
 const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
 const clamped = Math.max(-20, Math.min(20, px));
 return Math.exp(-clamped * 0.01);
}

/** Pinch (ctrl+wheel in Chromium/WebKitGTK/WebView2, gesture events in macOS WebKit) and
 * double-click zoom; two-finger scroll and drag pan while zoomed. */
export function attachImageZoom(
 stage: HTMLElement,
 image: HTMLImageElement,
 onZoomChange?: (zoomed: boolean) => void,
): { zoomed(): boolean; toggle(): boolean; reset(): void } {
 let view = FIT;
 const box = () => {
  const rect = stage.getBoundingClientRect();
  // `offsetWidth/Height` is the fitted (untransformed) size.
  const fitted = { width: image.offsetWidth, height: image.offsetHeight };
  return { stage: { width: rect.width, height: rect.height }, fitted, max: maxZoom(fitted, { width: image.naturalWidth, height: image.naturalHeight }) };
 };
 // Relative to the image's untransformed centre: the transformed box keeps its centre moved by
 // (tx, ty), since the transform origin is the centre.
 const point = (event: { clientX: number; clientY: number }) => {
  const r = image.getBoundingClientRect();
  return { x: event.clientX - (r.left + r.width / 2 - view.tx), y: event.clientY - (r.top + r.height / 2 - view.ty) };
 };
 const draw = () => {
  image.style.transform = view.scale === 1 && view.tx === 0 && view.ty === 0
   ? "" : `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`;
  const isZoomed = view.scale > 1;
  stage.classList.toggle("zoomed", isZoomed);
  onZoomChange?.(isZoomed);
 };
 stage.addEventListener("wheel", event => {
  const { stage: s, fitted, max } = box();
  if (event.ctrlKey) {
   const p = point(event);
   view = zoomAt(view, wheelZoomFactor(event.deltaY, event.deltaMode), p.x, p.y, fitted, s, max);
  } else if (view.scale > 1) {
   view = panBy(view, -event.deltaX, -event.deltaY, fitted, s);
  } else {
   return;
  }
  event.preventDefault();
  draw();
 }, { passive: false });
 let pinchFrom = FIT, pinchAt = { x: 0, y: 0 };
 stage.addEventListener("gesturestart", event => {
  event.preventDefault();
  pinchFrom = view;
  pinchAt = "clientX" in event ? point(event as unknown as MouseEvent) : { x: 0, y: 0 };
 });
 stage.addEventListener("gesturechange", event => {
  event.preventDefault();
  // WebKit's GestureEvent, which lib.dom does not declare.
  if (!("scale" in event) || typeof event.scale !== "number") return;
  const { stage: s, fitted, max } = box();
  view = zoomAt(pinchFrom, event.scale, pinchAt.x, pinchAt.y, fitted, s, max);
  draw();
 });
 stage.addEventListener("dblclick", event => {
  const { stage: s, fitted } = box();
  const p = point(event);
  view = view.scale > 1 ? FIT : zoomAt(FIT, 2, p.x, p.y, fitted, s);
  draw();
 });
 const pointers = new Map<number, { x: number; y: number }>();
 let lastPinch: { dist: number; midX: number; midY: number } | null = null;
 const pinchState = () => {
  const iter = pointers.values();
  const a = iter.next().value, b = iter.next().value;
  if (!a || !b) return null;
  return { dist: Math.hypot(b.x - a.x, b.y - a.y), midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
 };
 stage.addEventListener("pointerdown", event => {
  // Uncaptured at fit: only a touch is sure to report its release from outside the stage.
  if (event.pointerType !== "touch" && (view.scale <= 1 || event.button !== 0)) return;
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  // Capture only for a pan or pinch: a captured tap on the picture reports the stage as its
  // click target, which closes the viewer.
  if (view.scale > 1 || pointers.size >= 2) {
   for (const id of pointers.keys()) stage.setPointerCapture?.(id);
  }
  if (pointers.size === 1 && view.scale > 1) {
   stage.classList.add("dragging");
  } else if (pointers.size >= 2) {
   stage.classList.remove("dragging");
   lastPinch = pinchState();
  }
 });
 stage.addEventListener("pointermove", event => {
  const prev = pointers.get(event.pointerId);
  if (!prev) return;
  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  const { stage: s, fitted, max } = box();
  if (pointers.size >= 2) {
   const cur = pinchState();
   if (cur && lastPinch && lastPinch.dist > 0 && cur.dist > 0) {
    // Before the pan: the point is measured on the image as drawn.
    const p = point({ clientX: cur.midX, clientY: cur.midY });
    if (view.scale > 1) view = panBy(view, cur.midX - lastPinch.midX, cur.midY - lastPinch.midY, fitted, s);
    view = zoomAt(view, cur.dist / lastPinch.dist, p.x, p.y, fitted, s, max);
    draw();
   }
   lastPinch = cur;
   return;
  }
  if (view.scale <= 1) return;
  view = panBy(view, event.clientX - prev.x, event.clientY - prev.y, fitted, s);
  draw();
 });
 const release = (event: PointerEvent) => {
  if (!pointers.delete(event.pointerId)) return;
  lastPinch = pointers.size >= 2 ? pinchState() : null;
  if (pointers.size !== 1 || view.scale <= 1) stage.classList.remove("dragging");
 };
 stage.addEventListener("pointerup", release);
 stage.addEventListener("pointercancel", release);
 return {
  zoomed: () => view.scale > 1,
  toggle: () => {
   const { stage: s, fitted } = box();
   view = view.scale > 1 ? FIT : zoomAt(FIT, 2, 0, 0, fitted, s);
   draw();
   return view.scale > 1;
  },
  reset: () => {
   if (view.scale === 1 && view.tx === 0 && view.ty === 0) return;
   view = FIT;
   draw();
  },
 };
}
