import { describe, expect, test } from "bun:test";
import { displayShortcut, recordShortcut, type ShortcutPress } from "../src/voiceShortcut";

function press(code: string, modifiers: Partial<Omit<ShortcutPress, "code">> = {}): ShortcutPress {
  return { code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...modifiers };
}

describe("recording the voice key", () => {
  test("records the physical key with its modifiers in a fixed order", () => {
    expect(recordShortcut(press("Space", { shiftKey: true, metaKey: true }), true)).toEqual({ kind: "shortcut", accelerator: "Cmd+Shift+Space" });
    expect(recordShortcut(press("KeyV", { altKey: true, ctrlKey: true }), false)).toEqual({ kind: "shortcut", accelerator: "Ctrl+Alt+V" });
    // Off macOS the Windows or Super key is Super, which the desktop binds as such.
    expect(recordShortcut(press("Digit1", { metaKey: true }), false)).toEqual({ kind: "shortcut", accelerator: "Super+1" });
    expect(recordShortcut(press("ArrowUp", { ctrlKey: true }), false)).toEqual({ kind: "shortcut", accelerator: "Ctrl+Up" });
  });

  test("a key with no modifier, or Shift alone, is not a global shortcut; a function key is", () => {
    expect(recordShortcut(press("KeyA"), true)).toEqual({ kind: "needsModifier" });
    expect(recordShortcut(press("Space", { shiftKey: true }), true)).toEqual({ kind: "needsModifier" });
    expect(recordShortcut(press("F5"), false)).toEqual({ kind: "shortcut", accelerator: "F5" });
  });

  test("Esc alone cancels; a modifier alone keeps listening", () => {
    expect(recordShortcut(press("Escape"), true)).toEqual({ kind: "cancel" });
    expect(recordShortcut(press("ShiftLeft", { shiftKey: true }), true)).toEqual({ kind: "wait" });
    expect(recordShortcut(press("MetaLeft", { metaKey: true }), true)).toEqual({ kind: "wait" });
  });
});

describe("showing the voice key", () => {
  test("macOS writes modifier glyphs in its own order", () => {
    expect(displayShortcut("CmdOrCtrl+Shift+Space", true)).toBe("\u21E7\u2318Space");
    expect(displayShortcut("Cmd+Alt+Ctrl+k", true)).toBe("\u2303\u2325\u2318K");
  });

  test("elsewhere CmdOrCtrl is Ctrl", () => {
    expect(displayShortcut("CmdOrCtrl+Shift+Space", false)).toBe("Ctrl+Shift+Space");
    expect(displayShortcut("Super+1", false)).toBe("Super+1");
    expect(displayShortcut("Ctrl++", false)).toBe("Ctrl++");
  });

  test("no shortcut is Off", () => {
    expect(displayShortcut("", true)).toBe("Off");
  });
});
