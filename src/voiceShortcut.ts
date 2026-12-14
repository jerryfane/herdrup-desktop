// The voice key's accelerator (app/voice_key.go, mygo's GlobalShortcut): recorded from a key press
// in Settings, and shown the way the platform writes shortcuts.

/** The parts of a keydown a recorded shortcut reads. */
export interface ShortcutPress {
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** What a key press in the recorder means. */
export type ShortcutRecording =
  | { kind: "shortcut"; accelerator: string }
  /** Esc with no modifier: stop recording, keep the shortcut. */
  | { kind: "cancel" }
  /** A modifier alone, or a key the desktop cannot bind: keep listening. */
  | { kind: "wait" }
  /** A plain key: a global shortcut needs a modifier, or it would take that key from every app. */
  | { kind: "needsModifier" };

const NAMED_CODES: Record<string, string> = {
  Space: "Space", Tab: "Tab", Enter: "Enter", NumpadEnter: "Enter", Backspace: "Backspace", Delete: "Delete",
  Insert: "Insert", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'",
  Comma: ",", Period: ".", Slash: "/", Backquote: "`",
};

/** The accelerator key of a physical key (KeyboardEvent.code), so a layout or Shift changes
 *  nothing; null for a modifier or a key the desktop cannot bind. */
function acceleratorKey(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
  if (/^Numpad\d$/.test(code)) return "num" + code.slice(6);
  return NAMED_CODES[code] ?? null;
}

/** The shortcut a key press records. On macOS Command is "Cmd"; elsewhere the Windows or Super
 *  key is "Super". */
export function recordShortcut(press: ShortcutPress, mac: boolean): ShortcutRecording {
  const modifiers = [
    ...(press.metaKey ? [mac ? "Cmd" : "Super"] : []),
    ...(press.ctrlKey ? ["Ctrl"] : []),
    ...(press.altKey ? ["Alt"] : []),
    ...(press.shiftKey ? ["Shift"] : []),
  ];
  if (press.code === "Escape" && !modifiers.length) return { kind: "cancel" };
  const key = acceleratorKey(press.code);
  if (key === null) return { kind: "wait" };
  const functionKey = /^F\d+$/.test(key);
  // Shift alone changes what a key types; it is not enough for a global shortcut either.
  if (!functionKey && (!modifiers.length || modifiers.every(modifier => modifier === "Shift"))) return { kind: "needsModifier" };
  return { kind: "shortcut", accelerator: [...modifiers, key].join("+") };
}

const MAC_GLYPHS: Record<string, string> = {
  cmdorctrl: "\u2318", commandorcontrol: "\u2318", cmd: "\u2318", command: "\u2318", super: "\u2318", meta: "\u2318",
  ctrl: "\u2303", control: "\u2303", alt: "\u2325", option: "\u2325", shift: "\u21E7",
};
const OTHER_NAMES: Record<string, string> = {
  cmdorctrl: "Ctrl", commandorcontrol: "Ctrl", ctrl: "Ctrl", control: "Ctrl", cmd: "Super", command: "Super",
  super: "Super", meta: "Super", alt: "Alt", option: "Alt", shift: "Shift",
};
/** macOS's order of modifier glyphs: Control, Option, Shift, Command. */
const MAC_ORDER = ["\u2303", "\u2325", "\u21E7", "\u2318"];

/** An accelerator as the platform writes it: "⌘⇧Space" on macOS, "Ctrl+Shift+Space" elsewhere;
 *  "Off" for none. */
export function displayShortcut(accelerator: string, mac: boolean): string {
  if (!accelerator) return "Off";
  const parts = accelerator.endsWith("++") ? [...accelerator.slice(0, -2).split("+"), "+"] : accelerator.split("+");
  const key = parts.pop() ?? "";
  const shownKey = key.length === 1 ? key.toUpperCase() : key;
  if (!mac) return [...parts.map(part => OTHER_NAMES[part.toLowerCase()] ?? part), shownKey].join("+");
  const glyphs = parts.map(part => MAC_GLYPHS[part.toLowerCase()] ?? part);
  glyphs.sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
  return glyphs.join("") + shownKey;
}
