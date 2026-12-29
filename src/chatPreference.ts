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

/** A switch kept in this browser: `on` reads it, `change` stores it and tells who asked. */
function storedSwitch(key: string, byDefault: boolean) {
  const listeners = new Set<(on: boolean) => void>();
  return {
    on(): boolean {
      try { const kept = localStorage.getItem(key); return kept === null ? byDefault : kept === "true"; }
      catch { return byDefault; }
    },
    change(on: boolean) {
      localStorage.setItem(key, String(on));
      for (const listener of listeners) listener(on);
    },
    onChanged(listener: (on: boolean) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** Whether a run of agents' messages shows as one line until opened: the default (owner
 *  2026-12-29). */
export const { on: foldAgentMessages, change: changeFoldAgentMessages, onChanged: onFoldAgentMessagesChanged } = storedSwitch("chat.foldAgentMessages", true);

/** Whether chat shows every step with raw tool names, commands and paths.
 *  Default is false (simple view: one quiet plain-word summary line per work group). */
export const { on: chatShowDetails, change: changeChatShowDetails, onChanged: onChatShowDetailsChanged } = storedSwitch("chat.showDetails", false);
