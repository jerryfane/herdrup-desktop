// Settings → "Include guest prompts": whether prompt history lists prompts guests sent. Off by
// default and kept on this device, as herdrup's @AppStorage("promptLog.includeGuests").
const KEY = "promptLog.includeGuests";
const listeners = new Set<() => void>();
export function includeGuestPrompts(): boolean {
  try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
}
export function changeIncludeGuestPrompts(on: boolean) {
  localStorage.setItem(KEY, on ? "1" : "0");
  for (const listener of listeners) listener();
}
export function onIncludeGuestPromptsChanged(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
