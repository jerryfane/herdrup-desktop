import { expect, test } from "bun:test";
import { harnessTile } from "../src/agentActionsModel";
import {
  accountLabel, childFolder, FALLBACK_KINDS, folderProblem, initialAccount, initialKind, isStartShortcut, kindAccounts, kindName,
  lastAccount, lastKind, offeredKinds, parentFolder, rememberStart, startShortcutLabel, type AccountInfo,
} from "../src/createModel";

test("the agent menu offers the installed kinds in herdr's order, the fallback on a host that lists none, and nothing when none is installed", () => {
  expect(offeredKinds([
    { kind: "pi", installed: false }, { kind: "claude", installed: true }, { kind: "codex", installed: false },
    { kind: "opencode", installed: true }, { kind: "amp", installed: true },
  ])).toEqual(["claude", "opencode", "amp"]);
  expect(offeredKinds([])).toEqual([...FALLBACK_KINDS]);
  expect(offeredKinds([{ kind: "claude", installed: false }, { kind: "codex", installed: false }])).toEqual([]);
});

test("the composer opens on the last kind started while it is still installed, else omp if installed, else the first", () => {
  expect(initialKind(["omp", "claude", "codex"], null)).toBe("omp");
  expect(initialKind(["claude", "codex", "omp"], null)).toBe("omp");
  expect(initialKind(["omp", "claude", "codex"], "codex")).toBe("codex");
  expect(initialKind(["claude", "omp"], "gemini")).toBe("omp");
  expect(initialKind(["claude", "codex"], "codex")).toBe("codex");
  expect(initialKind(["claude", "codex"], "gemini")).toBe("claude");
  expect(initialKind(["claude", "codex"], null)).toBe("claude");
  expect(initialKind([...FALLBACK_KINDS], null)).toBe("claude");
  expect(initialKind(["opencode"], null)).toBe("opencode");
  expect(initialKind([], "claude")).toBe("");
});

test("every kind shows its maker's name, and a kind herdr added later shows its label", () => {
  expect(kindName("claude")).toBe("Claude Code");
  expect(kindName("gemini")).toBe("Gemini CLI");
  expect(kindName("opencode")).toBe("OpenCode");
  expect(kindName("newcomer")).toBe("newcomer");
});

test("a kind starts only under its own accounts; the last one comes back while it exists, else the default", () => {
  const accounts: AccountInfo[] = [
    { id: "claude-work", kind: "claude", label: "work", active: true },
    { id: "claude-personal", kind: "claude", label: "personal", active: false },
    { id: "codex-default", kind: "codex", label: "default", active: true },
  ];
  const claude = kindAccounts(accounts, "claude");
  expect(claude.map(a => a.id)).toEqual(["claude-work", "claude-personal"]);
  expect(kindAccounts(accounts, "gemini")).toEqual([]);
  expect(initialAccount(claude, "claude-personal")).toBe("claude-personal");
  expect(initialAccount(claude, "codex-default")).toBe("");
  expect(initialAccount(claude, null)).toBe("");
  expect(accountLabel(claude, "claude-work")).toBe("work");
  expect(accountLabel(claude, "")).toBe("Default account");
});

test("an account labelled Default isn't named as the harness's default, and accounts sharing a label show their IDs", () => {
  const accounts: AccountInfo[] = [
    { id: "claude-default", kind: "claude", label: "Default" },
    { id: "claude-work", kind: "claude", label: "work" },
    { id: "claude-work-2", kind: "claude", label: "Work" },
    { id: "claude-da", kind: "claude", label: "default account" },
  ];
  expect(accountLabel(accounts, "")).toBe("Default account");
  expect(accountLabel(accounts, "claude-default")).toBe("Default");
  expect(accountLabel(accounts, "claude-work")).toBe("work (claude-work)");
  expect(accountLabel(accounts, "claude-work-2")).toBe("Work (claude-work-2)");
  expect(accountLabel(accounts, "claude-da")).toBe("default account (claude-da)");
});

test("the folder takes an absolute path or nothing, and walks up and down by name", () => {
  expect(folderProblem("")).toBe("");
  expect(folderProblem("  /home/dev/web ")).toBe("");
  expect(folderProblem("home/dev")).toBe("Absolute path, or leave blank for current folder.");
  expect(parentFolder("/home/dev/web")).toBe("/home/dev");
  expect(parentFolder("/home/dev/")).toBe("/home");
  expect(parentFolder("/home")).toBe("/");
  expect(parentFolder("/")).toBe("/");
  expect(childFolder("/home/dev", "web")).toBe("/home/dev/web");
  expect(childFolder("/", "srv")).toBe("/srv");
});

test("Cmd+Enter starts on a Mac and Ctrl+Enter elsewhere, never mid-composition, and the hint says which", () => {
  const key = (over: Partial<Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "isComposing">>) =>
    ({ key: "Enter", metaKey: false, ctrlKey: false, isComposing: false, ...over });
  expect(isStartShortcut(key({ metaKey: true }), true)).toBe(true);
  expect(isStartShortcut(key({ ctrlKey: true }), true)).toBe(false);
  expect(isStartShortcut(key({ ctrlKey: true }), false)).toBe(true);
  expect(isStartShortcut(key({ metaKey: true }), false)).toBe(false);
  expect(isStartShortcut(key({}), false)).toBe(false);
  expect(isStartShortcut(key({ ctrlKey: true, isComposing: true }), false)).toBe(false);
  expect(isStartShortcut(key({ key: "a", ctrlKey: true }), false)).toBe(false);
  expect(startShortcutLabel(true)).toBe("⌘↵ to start");
  expect(startShortcutLabel(false)).toBe("Ctrl ↵ to start");
});

test("a start remembers its kind and that kind's account; a store that throws forgets quietly", () => {
  const data = new Map<string, string>();
  const store = () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } });
  expect(lastKind(store)).toBeNull();
  rememberStart(store, "dev@a:22", "claude", "claude-work");
  rememberStart(store, "dev@a:22", "codex", "");
  expect(lastKind(store)).toBe("codex");
  expect(lastAccount(store, "dev@a:22", "claude")).toBe("claude-work");
  expect(lastAccount(store, "dev@a:22", "codex")).toBe("");
  // Another machine's registry may hold a different "claude-work": nothing is remembered for it.
  expect(lastAccount(store, "dev@b:22", "claude")).toBeNull();
  // A machine ID holding the separator can't reach another machine's key.
  rememberStart(store, "a/claude", "codex", "codex-x");
  expect(lastAccount(store, "a", "claude/codex")).toBeNull();
  const broken = () => ({ getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } });
  expect(() => rememberStart(broken, "dev@a:22", "claude", "")).not.toThrow();
  expect(lastKind(broken)).toBeNull();
  expect(lastAccount(broken, "dev@a:22", "claude")).toBeNull();
  // A page denied storage throws on the localStorage getter itself.
  const denied = (): Storage => { throw new DOMException("The operation is insecure.", "SecurityError"); };
  expect(() => rememberStart(denied, "dev@a:22", "claude", "")).not.toThrow();
  expect(lastKind(denied)).toBeNull();
  expect(lastAccount(denied, "dev@a:22", "claude")).toBeNull();
});

test("the agent menu's tiles match the agent sheet's badges", () => {
  expect(harnessTile("claude")).toEqual({ tint: 1, glyph: "\u2731" });
  expect(harnessTile("codex")).toEqual({ tint: 2, glyph: "C" });
  expect(harnessTile("gemini")).toEqual({ tint: 3, glyph: "\u2726" });
  expect(harnessTile("opencode")).toEqual({ tint: 0, glyph: "O" });
});
