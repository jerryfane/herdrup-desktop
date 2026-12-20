import { Symbols } from "./mygo";

const symbolCache = new Map<string, Promise<HTMLElement>>();

/** An SF Symbol at a point size and weight, tinted by CSS `color`. Symbols
 * draws at 1, 2 or 3 pixels per point, so the page's ratio is clamped to
 * that. A symbol that fails is logged and left empty, not cached, so one
 * missing icon never stops the page from drawing. */
export function symbol(name: string, size: number, weight: string): Promise<HTMLElement> {
  const key = `${name}/${size}/${weight}`;
  let made = symbolCache.get(key);
  if (!made) {
    const scale = Math.min(3, Math.max(1, Math.round(devicePixelRatio)));
    // Through a promise, so a bridge that throws at once fails like one that rejects.
    made = Promise.resolve().then(() => Symbols.image(name, size, weight, scale)).then((img) => {
      const el = document.createElement("span");
      el.className = "sym";
      el.style.width = `${img.width}px`;
      el.style.height = `${img.height}px`;
      el.style.setProperty("--sym", `url("${img.dataURL}")`);
      return el;
    });
    symbolCache.set(key, made);
    made.catch(() => symbolCache.delete(key));
  }
  return made.then(
    (el) => el.cloneNode(true) as HTMLElement,
    (err) => {
      console.error(`symbol ${key}:`, err);
      const empty = document.createElement("span");
      empty.className = "sym";
      empty.dataset.symbolMissing = "true";
      return empty;
    },
  );
}

/** Whether `el` is a rendered symbol icon (present and not the empty fallback
 *  returned by `symbol()` after a failed icon render). */
export function isRenderedSymbol(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.dataset.symbolMissing === "true") return false;
  if (el.classList.contains("sym")) {
    const sym = typeof el.style.getPropertyValue === "function"
      ? el.style.getPropertyValue("--sym")
      : (el.style as unknown as Record<string, string>)["--sym"];
    return Boolean(sym || el.style.width);
  }
  return true;
}

/** A symbol that fills in once drawn; `display: contents`, so it lays out as
 * the symbol itself. */
export function symbolNow(name: string, size: number, weight: string, cls = ""): HTMLElement {
  const host = document.createElement("span");
  host.className = "gi" + (cls ? " " + cls : "");
  void symbol(name, size, weight).then((s) => host.replaceChildren(s));
  return host;
}
