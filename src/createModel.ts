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

/** The kind the composer opens with: the last one started if it is still offered, else omp if
 *  installed, else the first. */
export function initialKind(offered: readonly string[], last: string | null): string {
  if (last !== null && offered.includes(last)) return last;
  return offered.includes("omp") ? "omp" : offered[0] ?? "";
}

/** The accounts kind can start under (herdr refuses another kind's). */
export function kindAccounts(accounts: readonly AccountInfo[], kind: string): AccountInfo[] {
  return accounts.filter(a => a.kind === kind);
}
/** The account a kind opens with on a machine: the last one it started under there if it still
 *  exists, else "" (the harness's default credentials). */
export function initialAccount(accounts: readonly AccountInfo[], last: string | null): string {
  return last !== null && accounts.some(a => a.id === last) ? last : "";
}

/** The harness's own credentials, as the account chip and list name them. */
const DEFAULT_ACCOUNT = "Default account";

/** The account chip's and item's name: the account's own label, with its ID when another of the
 *  kind's accounts or the default account shares that label (so an account labelled "Default
 *  account" isn't taken for the harness's credentials, and the plainer "Default" reads apart). */
export function accountLabel(accounts: readonly AccountInfo[], id: string): string {
  if (id === "") return DEFAULT_ACCOUNT;
  const own = accounts.find(a => a.id === id);
  if (!own?.label) return id;
  const same = (label: string) => label.toLowerCase() === own.label.toLowerCase();
  const twin = same(DEFAULT_ACCOUNT) || accounts.some(a => a.id !== id && same(a.label));
  return twin ? `${own.label} (${id})` : own.label;
}

/** Why a typed folder can't be used, or "" when it can (empty: herdr's default folder). */
export function folderProblem(path: string): string {
  const p = path.trim();
  return p === "" || p.startsWith("/") ? "" : "Absolute path, or leave blank for current folder.";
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
// Account IDs are unique only within one machine's registry (herdr makes them from labels), so
// the account a kind last started under is kept per machine: another machine's "work" is never
// picked for it. The machine ID can't hold a "/" once encoded.
const accountKey = (machine: string, kind: string) => `newAgent.account.${encodeURIComponent(machine)}/${kind}`;
type Store = Pick<Storage, "getItem" | "setItem">;

/** The page's storage is fetched inside each guard: a page denied it throws on the getter
 *  itself (localStorage), and then the composer opens on the first kind and the default. */
export function lastKind(store: () => Store): string | null {
  try { return store().getItem(KIND_KEY); } catch { return null; }
}
/** The account kind last started under on machine (a board's machineID). */
export function lastAccount(store: () => Store, machine: string, kind: string): string | null {
  try { return store().getItem(accountKey(machine, kind)); } catch { return null; }
}
export function rememberStart(store: () => Store, machine: string, kind: string, account: string): void {
  try { const s = store(); s.setItem(KIND_KEY, kind); s.setItem(accountKey(machine, kind), account); } catch { /* the next one opens with the first kind */ }
}
