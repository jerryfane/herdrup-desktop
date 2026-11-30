// A form field (shadcn Form/Field, components/forms.css): a sentence-case label over the control,
// an optional description, and an error line the control names in aria-describedby, so a reader
// hears the label, then the description, then what is wrong.

let serial = 0;

export interface FormField {
  root: HTMLElement;
  /** Shows the error line and marks the control aria-invalid; null clears both. */
  invalid(message: string | null): void;
}

export function formField(label: string, control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, hint?: string): FormField {
  const id = control.id || `form-field-${++serial}`;
  control.id = id;
  control.classList.add("text-input");
  const root = document.createElement("div"); root.className = "form-field";
  const caption = document.createElement("label"); caption.className = "form-field-label"; caption.htmlFor = id; caption.textContent = label;
  const error = document.createElement("p"); error.className = "form-field-error"; error.id = `${id}-error`; error.hidden = true;
  const described: string[] = [];
  root.append(caption, control);
  if (hint) {
    const note = document.createElement("p"); note.className = "form-field-hint"; note.id = `${id}-hint`; note.textContent = hint;
    root.append(note); described.push(note.id);
  }
  root.append(error); described.push(error.id);
  control.setAttribute("aria-describedby", described.join(" "));
  return {
    root,
    invalid(message) {
      error.textContent = message ?? ""; error.hidden = message === null;
      if (message === null) control.removeAttribute("aria-invalid"); else control.setAttribute("aria-invalid", "true");
    },
  };
}
