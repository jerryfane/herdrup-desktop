import { expect, test } from "bun:test";
import { attachImageZoom, FIT, MAX_ZOOM, maxZoom, panBy, wheelZoomFactor, zoomAt } from "../src/imageZoom";

const fitted = { width: 400, height: 300 }, stage = { width: 400, height: 600 };

test("pinching keeps the pixel under the pointer in place", () => {
 // The image fills the stage; the point (100, 50) from the centre shows image point (100, 50).
 const v = zoomAt(FIT, 2, 100, 50, fitted, fitted);
 expect(v.scale).toBe(2);
 expect({ x: (100 - v.tx) / v.scale, y: (50 - v.ty) / v.scale }).toEqual({ x: 100, y: 50 });
});

test("zoom stays between fit and the maximum, and fit recentres", () => {
 expect(zoomAt(FIT, 100, 0, 0, fitted, stage).scale).toBe(MAX_ZOOM);
 const zoomed = zoomAt(FIT, 3, 150, 100, fitted, stage);
 expect(zoomAt(zoomed, 0.01, -150, -100, fitted, stage)).toEqual({ scale: 1, tx: 0, ty: 0 });
 expect(zoomAt(zoomed, Number.NaN, 0, 0, fitted, stage)).toEqual(zoomed);
});

test("a very tall image zooms to its natural size, others to the usual maximum", () => {
 const tall = { width: 69, height: 648 }, window = { width: 1365, height: 768 };
 const scale = zoomAt(FIT, 1000, 0, 0, tall, window, maxZoom(tall, { width: 1280, height: 12000 })).scale;
 expect(tall.width * scale).toBeCloseTo(1280);
 expect(maxZoom(fitted, { width: 800, height: 600 })).toBe(MAX_ZOOM);
 expect(maxZoom({ width: 0, height: 0 }, { width: 800, height: 600 })).toBe(MAX_ZOOM);
});

test("panning stops at the image edge and never moves an axis that fits", () => {
 const v = zoomAt(FIT, 2, 0, 0, fitted, stage); // 800 x 600 in a 400 x 600 stage
 const far = panBy(v, 10_000, 10_000, fitted, stage);
 expect(far.tx).toBe(200);
 expect(far.ty).toBe(0);
 expect(panBy(FIT, 50, 50, fitted, stage)).toEqual(FIT);
});

test("wheelZoomFactor clamps mouse-wheel notches and normalizes line mode", () => {
 // One 100px mouse notch should not jump ~2.7x; two notches stay well below MAX_ZOOM.
 const oneNotch = wheelZoomFactor(-100, 0);
 expect(oneNotch).toBeGreaterThan(1.1);
 expect(oneNotch).toBeLessThan(1.3);
 expect(oneNotch * oneNotch).toBeLessThan(2);
 // Line-mode wheel (deltaY = -3, deltaMode = 1) produces a usable zoom step.
 const lineNotch = wheelZoomFactor(-3, 1);
 expect(lineNotch).toBeCloseTo(oneNotch);
 // Small trackpad pinch deltas remain proportional.
 expect(wheelZoomFactor(-4, 0)).toBeCloseTo(Math.exp(0.04));
 expect(wheelZoomFactor(0, 0)).toBe(1);
});

test("two-finger touch pinch zooms instead of replacing a single-pointer drag", () => {
 const captured: number[] = [];
 const listeners = new Map<string, Array<(ev: unknown) => void>>();
 const classes = new Set<string>();
 const stageEl = {
  addEventListener: (type: string, fn: (ev: unknown) => void) => {
   const list = listeners.get(type) ?? [];
   list.push(fn);
   listeners.set(type, list);
  },
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
  setPointerCapture: (id: number) => { captured.push(id); },
  classList: {
   add: (c: string) => classes.add(c),
   remove: (c: string) => classes.delete(c),
   toggle: (c: string, on?: boolean) => { if (on) classes.add(c); else classes.delete(c); },
  },
 } as unknown as HTMLElement;
 const imgEl = {
  offsetWidth: 400,
  offsetHeight: 300,
  clientWidth: 400,
  clientHeight: 300,
  naturalWidth: 800,
  naturalHeight: 600,
  style: { transform: "" },
  // As a browser does: the drawn transform moves and scales the rect around its centre.
  getBoundingClientRect: () => {
   const [, tx = 0, ty = 0, scale = 1] = (/translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(imgEl.style.transform) ?? []).map(Number);
   return { left: 200 + tx - 200 * scale, top: 150 + ty - 150 * scale, width: 400 * scale, height: 300 * scale };
  },
 } as unknown as HTMLImageElement;
 const emit = (type: string, ev: Record<string, unknown>) => {
  for (const fn of listeners.get(type) ?? []) fn(ev);
 };

 const ctrl = attachImageZoom(stageEl, imgEl);
 expect(ctrl.zoomed()).toBe(false);
 emit("pointerdown", { pointerId: 1, pointerType: "touch", button: 0, clientX: 150, clientY: 150 });
 // Captured, a tap on the picture would report the stage as its target and close the viewer.
 expect(captured).toEqual([]);
 emit("pointerdown", { pointerId: 2, pointerType: "touch", button: 0, clientX: 250, clientY: 150 });
 expect(captured).toEqual([1, 2]);
 // Spread fingers from 100px apart to 200px apart -> 2x zoom.
 emit("pointermove", { pointerId: 2, pointerType: "touch", clientX: 350, clientY: 150 });
 expect(ctrl.zoomed()).toBe(true);
 expect(imgEl.style.transform).toContain("scale(2)");
 // Both fingers move on while spreading further: the pixel between them stays between them.
 const under = (x: number, y: number) => {
  const r = imgEl.getBoundingClientRect();
  return [(x - r.left) / r.width, (y - r.top) / r.height];
 };
 const before = under(250, 150);
 emit("pointermove", { pointerId: 2, pointerType: "touch", clientX: 390, clientY: 170 });
 const after = under(270, 160);
 expect(after[0]).toBeCloseTo(before[0]!, 5);
 expect(after[1]).toBeCloseTo(before[1]!, 5);
 emit("pointerup", { pointerId: 2 });
 emit("pointerup", { pointerId: 1 });
 expect(classes.has("dragging")).toBe(false);

 // A pen pressed at fit is not captured, so its release outside never arrives: it must not
 // stay behind and pan the image once zoomed.
 ctrl.reset();
 emit("pointerdown", { pointerId: 3, pointerType: "pen", button: 0, clientX: 150, clientY: 150 });
 ctrl.toggle();
 const drawn = imgEl.style.transform;
 emit("pointermove", { pointerId: 3, pointerType: "pen", clientX: 50, clientY: 50 });
 expect(imgEl.style.transform).toBe(drawn);
});

test("a long narrow picture with a border still zooms to its own full size", () => {
 const listeners = new Map<string, (ev: unknown) => void>();
 const stage = {
  addEventListener: (type: string, fn: (ev: unknown) => void) => { listeners.set(type, fn); },
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
  classList: { add() {}, remove() {}, toggle() {} },
 } as unknown as HTMLElement;
 const style = { transform: "" };
 const image = { offsetWidth: 12, offsetHeight: 400, clientWidth: 10, clientHeight: 398, naturalWidth: 1000, naturalHeight: 39800, style, getBoundingClientRect: () => ({ left: 194, top: 0, width: 12, height: 400 }) } as unknown as HTMLImageElement;
 attachImageZoom(stage, image);
 for (let i = 0; i < 40; i++) listeners.get("wheel")!({ ctrlKey: true, deltaX: 0, deltaY: -200, deltaMode: 0, clientX: 200, clientY: 200, preventDefault() {} });
 expect(style.transform).toContain("scale(100)");
});

test("a zoomed picture pans to every edge of a stage with uneven padding", () => {
 // Tall and small pictures in the reply viewer's stage: beside a filmstrip (36 above, 84 below)
 // and on a phone (72 above, 36 below).
 for (const { width, height, top, bottom } of [{ width: 1000, height: 800, top: 36, bottom: 84 }, { width: 390, height: 844, top: 72, bottom: 36 }]) {
  for (const image of [{ width: 200, height: height - top - bottom }, { width: 60, height: 40 }]) {
   const listeners = new Map<string, (ev: unknown) => void>();
   const stageEl = {
    addEventListener: (type: string, fn: (ev: unknown) => void) => { listeners.set(type, fn); },
    getBoundingClientRect: () => ({ left: 10, top: 20, width, height }),
    classList: { add() {}, remove() {}, toggle() {} },
   } as unknown as HTMLElement;
   const style = { transform: "" };
   const drawn = () => {
    const [, tx = 0, ty = 0, scale = 1] = (/translate\((.+)px, (.+)px\) scale\((.+)\)/.exec(style.transform) ?? []).map(Number);
    const x = 10 + width / 2 + tx, y = 20 + top + (height - top - bottom) / 2 + ty;
    return { left: x - image.width * scale / 2, top: y - image.height * scale / 2, width: image.width * scale, height: image.height * scale };
   };
   const imageEl = { offsetWidth: image.width, offsetHeight: image.height, naturalWidth: image.width, naturalHeight: image.height, style, getBoundingClientRect: drawn } as unknown as HTMLImageElement;
   const zoom = attachImageZoom(stageEl, imageEl);
   const wheel = (deltaY: number, ctrlKey: boolean) => listeners.get("wheel")!({ ctrlKey, deltaX: 0, deltaY, deltaMode: 0, clientX: 10 + width / 2, clientY: 20 + height / 2, preventDefault() {} });
   for (let notch = 0; notch < 12; notch++) {
    wheel(-20, true);
    expect(zoom.zoomed()).toBe(true);
    wheel(-10_000, false);
    const above = drawn().top - 20;
    wheel(20_000, false);
    const below = 20 + height - (drawn().top + drawn().height);
    if (drawn().height > height) {
     // Panned all the way, the edge meets the stage's edge: nothing is cut off, nothing gapes.
     expect(above).toBeCloseTo(0, 6);
     expect(below).toBeCloseTo(0, 6);
    } else {
     // It fits: all of it shows.
     expect(above).toBeGreaterThan(-1e-6);
     expect(below).toBeGreaterThan(-1e-6);
    }
   }
   for (let notch = 0; notch < 20; notch++) wheel(20, true);
   expect(zoom.zoomed()).toBe(false);
   expect(style.transform).toBe("");
  }
 }
});
