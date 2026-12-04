// The sidebar search (agents, Gram) as shadcn's Command input behaves (proposed search.html): a
// type=search field named for what it searches, a clear button while there is text (forms.css
// hides it on the placeholder, so a query set from code shows it too), and Esc that clears the
// query first and leaves the field on the next press.
import { symbolNow } from "./symbol";

/** Wires `input` in `field`; `changed` runs after a clear, typing stays the caller's input
 *  listener. `onDismiss` runs when Esc is pressed on an already-empty field. */
export function searchField(field: HTMLElement, input: HTMLInputElement, label: string, changed: () => void, onDismiss?: () => void): void {
  input.type = "search";
  input.setAttribute("aria-label", label);
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "search-clear";
  clear.setAttribute("aria-label", "Clear search");
  clear.append(symbolNow("xmark.circle.fill", 15, "regular"));
  // The field keeps the focus through a click on the clear button.
  clear.addEventListener("pointerdown", e => e.preventDefault());
  clear.addEventListener("click", e => {
    e.preventDefault();
    e.stopPropagation();
    input.value = "";
    changed();
    input.focus();
  });
  input.addEventListener("keydown", e => {
    if (e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (input.value === "") {
      const prev = document.activeElement;
      onDismiss?.();
      if (document.activeElement === prev || document.activeElement === input) input.blur();
      return;
    }
    input.value = "";
    changed();
  });
  field.append(clear);
}
