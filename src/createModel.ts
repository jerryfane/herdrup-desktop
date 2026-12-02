// The New agent composer's choices (create.ts showNewAgent), apart from the DOM: which agent
// kinds it offers and which it picks, the accounts a kind can start under, and the folder path.

/** herdrapi.AgentKindInfo, as Desk.CreationKinds lists it (herdr agent.kinds). */
export interface KindInfo { kind: string; installed: boolean }
/** herdrapi.AccountInfo, as Desk.CreationAccounts lists it (herdr accounts.list). */
export interface AccountInfo { id: string; kind: string; label: string; active?: boolean }

/** A host without agent.kinds lists none: it still starts these. */
export const FALLBACK_KINDS = ["claude", "codex", "gemini"] as const;

/** herdr's agent labels (src/detect/mod.rs Agent::ALL), named as their makers name them. */
const KIND_NAMES: Record<string, string> = {
  pi: "Pi", claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", cursor: "Cursor", devin: "Devin",
  agy: "Antigravity", cline: "Cline", omp: "Oh My Pi", mastracode: "Mastra Code", opencode: "OpenCode",
  copilot: "GitHub Copilot", kimi: "Kimi", kiro: "Kiro", droid: "Droid", amp: "Amp", grok: "Grok",
  hermes: "Hermes", kilo: "Kilo Code", qodercli: "Qoder", qwen: "Qwen Code", letta: "Letta Code", maki: "Maki",
  muse: "Muse",
};

/** The name the composer shows for kind; a kind herdr added since shows its label. */
export function kindName(kind: string): string {
  return KIND_NAMES[kind] ?? kind;
}

/** The kinds the agent menu offers, in herdr's order: the installed ones. A host that lists none
 *  (an older herdr) offers the fallback; one that lists kinds but has none installed offers none. */
export function offeredKinds(kinds: readonly KindInfo[]): string[] {
  if (kinds.length === 0) return [...FALLBACK_KINDS];
  return kinds.filter(k => k.installed).map(k => k.kind);
}

/** The kind the composer opens with: the last one started if it is still offered, else the first. */
export function initialKind(offered: readonly string[], last: string | null): string {
  return last !== null && offered.includes(last) ? last : offered[0] ?? "";
}

/** The accounts kind can start under (herdr refuses another kind's). */
export function kindAccounts(accounts: readonly AccountInfo[], kind: string): AccountInfo[] {
  return accounts.filter(a => a.kind === kind);
}

/** The account a kind opens with: the last one it started under if it still exists, else ""
 *  (the harness's default credentials). */
export function initialAccount(accounts: readonly AccountInfo[], last: string | null): string {
  return last !== null && accounts.some(a => a.id === last) ? last : "";
}

/** The account chip's label: the account's own, or Default for the harness's credentials. */
export function accountLabel(accounts: readonly AccountInfo[], id: string): string {
  return accounts.find(a => a.id === id)?.label || (id === "" ? "Default" : id);
}

/** Why a typed folder can't be used, or "" when it can (empty: herdr's default folder). */
export function folderProblem(path: string): string {
  const p = path.trim();
  return p === "" || p.startsWith("/") ? "" : "Use an absolute path on the remote machine, or leave this empty.";
}

/** The folder above path ("/" stays "/"). */
export function parentFolder(path: string): string {
  return path.replace(/\/+$/, "").replace(/\/[^/]*$/, "") || "/";
}

/** The subfolder name of path. */
export function childFolder(path: string, name: string): string {
  return `${path.replace(/\/+$/, "")}/${name}`;
}

/** Cmd+Enter on a Mac, Ctrl+Enter elsewhere: the composer's send. */
export function isStartShortcut(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "isComposing">, mac: boolean): boolean {
  return event.key === "Enter" && !event.isComposing && (mac ? event.metaKey : event.ctrlKey);
}

export function startShortcutLabel(mac: boolean): string {
  return mac ? "⌘↵ to start" : "Ctrl ↵ to start";
}

const KIND_KEY = "newAgent.kind";
const accountKey = (kind: string) => `newAgent.account.${kind}`;
type Store = Pick<Storage, "getItem" | "setItem">;

/** The last kind started, and the account it last started under. */
export function lastKind(store: Store): string | null {
  try { return store.getItem(KIND_KEY); } catch { return null; }
}
export function lastAccount(store: Store, kind: string): string | null {
  try { return store.getItem(accountKey(kind)); } catch { return null; }
}
export function rememberStart(store: Store, kind: string, account: string): void {
  try { store.setItem(KIND_KEY, kind); store.setItem(accountKey(kind), account); } catch { /* the next one opens with the first kind */ }
}
