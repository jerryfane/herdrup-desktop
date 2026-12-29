// App/ChatPreference.swift: the stored default is separate from a manual
// per-agent choice, which lives only for this app session. Topics opens only
// where the agent offers topics (topicsModel.ts resolvedChoice); elsewhere a
// Topics default opens Chat, so agents without topics look as before.
export type ChatMode = "topics" | "chat" | "terminal";
export function chatModeOf(value: string | null): ChatMode {
  return value === "terminal" || value === "topics" ? value : "chat";
}
export function defaultChatMode(): ChatMode {
  try { return chatModeOf(localStorage.getItem("chat.ompOpensIn")); }
  catch { return "chat"; }
}
export function changeDefaultChatMode(mode: ChatMode) {
  localStorage.setItem("chat.ompOpensIn", mode);
}

const KEEP_TOOLS_OPEN_KEY = "chat.keepToolsOpen";

export function keepChatToolsOpen(): boolean {
  try { return localStorage.getItem(KEEP_TOOLS_OPEN_KEY) === "true"; }
  catch { return false; }
}

export function changeKeepChatToolsOpen(open: boolean) {
  localStorage.setItem(KEEP_TOOLS_OPEN_KEY, String(open));
}

const FOLD_AGENTS_KEY = "chat.foldAgentMessages";
const foldAgentsListeners = new Set<(fold: boolean) => void>();

/** Whether a run of agents' messages shows as one line until opened: the default (owner
 *  2026-12-29). */
export function foldAgentMessages(): boolean {
  try { return localStorage.getItem(FOLD_AGENTS_KEY) !== "false"; }
  catch { return true; }
}

export function changeFoldAgentMessages(fold: boolean) {
  localStorage.setItem(FOLD_AGENTS_KEY, String(fold));
  for (const listener of foldAgentsListeners) listener(fold);
}

export function onFoldAgentMessagesChanged(listener: (fold: boolean) => void): () => void {
  foldAgentsListeners.add(listener);
  return () => { foldAgentsListeners.delete(listener); };
}

const SHOW_DETAILS_KEY = "chat.showDetails";
const showDetailsListeners = new Set<(show: boolean) => void>();

/** Whether chat shows every step with raw tool names, commands and paths.
 *  Default is false (simple view: one quiet plain-word summary line per work group). */
export function chatShowDetails(): boolean {
  try { return localStorage.getItem(SHOW_DETAILS_KEY) === "true"; }
  catch { return false; }
}

export function changeChatShowDetails(show: boolean) {
  localStorage.setItem(SHOW_DETAILS_KEY, show ? "true" : "false");
  for (const listener of showDetailsListeners) listener(show);
}

export function onChatShowDetailsChanged(listener: (show: boolean) => void): () => void {
  showDetailsListeners.add(listener);
  return () => { showDetailsListeners.delete(listener); };
}
