// A form field (shadcn Form/Field, components/forms.css): a sentence-case label over the control
// (a text field, or a picker's button drawn as one), descriptions named by the control, and an
// error line created only when needed, announced when it appears or changes (role alert).

let serial = 0;

export interface FormField {
  root: HTMLElement;
  /** Shows the error line (announced) and marks the control aria-invalid; null clears both. The
   *  message already shown is left as it is, so a caller repeating it (a poll) doesn't announce it again. */
  invalid(message: string | null): void;
}

/** `labelEnd`: shown at the end of the label row (form-field-label-row), as the password prompt
 *  puts the host's address there. */
export function formField(label: string, control: HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement, hint?: string, descriptions: readonly HTMLElement[] = [], labelEnd?: HTMLElement): FormField {
  const id = control.id || `form-field-${++serial}`;
  control.id = id;
  control.classList.add("text-input");
  const root = document.createElement("div"); root.className = "form-field";
  const caption = document.createElement("label"); caption.className = "form-field-label"; caption.htmlFor = id; caption.textContent = label;
  const described: string[] = [];
  if (labelEnd) {
    const row = document.createElement("div"); row.className = "form-field-label-row";
    row.append(caption, labelEnd); root.append(row, control);
  } else root.append(caption, control);
  if (hint) {
    const note = document.createElement("p"); note.className = "form-field-hint"; note.id = `${id}-hint`; note.textContent = hint;
    root.append(note); described.push(note.id);
  }
  for (const [index, note] of descriptions.entries()) {
    note.id ||= `${id}-description-${index + 1}`;
    root.append(note); described.push(note.id);
  }
  let error: HTMLParagraphElement | undefined;
  const describe = (withError: boolean) => {
    const ids = withError ? [...described, error!.id] : described;
    if (ids.length) control.setAttribute("aria-describedby", ids.join(" "));
    else control.removeAttribute("aria-describedby");
  };
  describe(false);
  return {
    root,
    invalid(message) {
      if (message !== null) {
        if (!error) {
          error = document.createElement("p"); error.className = "form-field-error"; error.id = `${id}-error`; error.setAttribute("role", "alert");
          root.append(error);
        }
        // Rewriting the same text is a change to the live region: an assistive reader says it again.
        if (error.textContent !== message) error.textContent = message;
        error.hidden = false;
        control.setAttribute("aria-invalid", "true");
      } else {
        if (error) { error.textContent = ""; error.hidden = true; }
        control.removeAttribute("aria-invalid");
      }
      describe(message !== null);
    },
  };
}
