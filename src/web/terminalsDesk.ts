// desk_terminals.go for the browser's owner link: server-backed plain shell terminals read from
// herdr pane.list, plus pane.rename and pane.close. Opening one is desk.ts openTerminalView;
// creating one is createDesk.ts.

import type { AgentTarget, Desk as GoDesk, TerminalList, TerminalPane } from "../mygo";
import { isPlainTerminalPane, plainTerminalPanes, type RawPaneInfo } from "../terminalListModel";
import { ErrUnsupported } from "./engine";
import { boardLink, ownerCall, OwnerRefusedError, type OwnerLink } from "./ownerLink";

import type { PlainService } from "./webBind";
type DeskFns = PlainService<typeof GoDesk>;

/** Legacy localStorage key from before server-backed terminals; migrated once per host and deleted. */
export const SAVED_TERMINALS_KEY = "herdrup.web.terminals";

const migratingHosts = new Map<string, Promise<void>>();

/** Reads pane.list for link's whole session. Returns null when the server lacks pane.list or
 *  refuses it on this grant, so callers hide only the terminal list without crashing. */
export async function listSessionPanes(link: OwnerLink, signal?: AbortSignal): Promise<RawPaneInfo[] | null> {
  try {
    const result = await ownerCall<{ panes?: RawPaneInfo[] }>("pane.list", {}, "pane_list", signal ? { link, signal } : { link });
    return Array.isArray(result.panes) ? result.panes : [];
  } catch (error) {
    if (error instanceof ErrUnsupported || error instanceof OwnerRefusedError) return null;
    throw error;
  }
}

/** Looks up a single live plain-shell pane on link from pane.list. */
export async function findSessionTerminal(link: OwnerLink, paneID: string): Promise<TerminalPane> {
  const panes = await listSessionPanes(link);
  if (panes === null) throw new Error("terminal pane not found");
  const found = plainTerminalPanes(panes).find(term => term.paneID === paneID);
  if (!found) throw new Error("terminal pane not found");
  return found;
}

/** One-shot migration from legacy localStorage saved terminals for link's host: renames any live
 *  pane whose server label is empty, then removes the host (and the key once empty). Failures are
 *  logged and never retried. */
async function migrateLegacyWebTerminals(link: OwnerLink, panes: RawPaneInfo[]): Promise<void> {
  if (typeof localStorage === "undefined") return;
  let raw: string | null;
  try {
    raw = localStorage.getItem(SAVED_TERMINALS_KEY);
  } catch {
    return;
  }
  if (raw === null) return;
  const host = link.machine.hostID;
  const inflight = migratingHosts.get(host);
  if (inflight) return inflight;

  const task = (async () => {
    let all: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("invalid legacy terminal store");
      }
      all = parsed as Record<string, unknown>;
    } catch (error) {
      console.warn("terminals migration: unreadable store, dropping:", error);
      try { localStorage.removeItem(SAVED_TERMINALS_KEY); } catch {}
      return;
    }
    if (Object.keys(all).length === 0) {
      try { localStorage.removeItem(SAVED_TERMINALS_KEY); } catch {}
      return;
    }
    if (!(host in all)) return;

    const entries = all[host];
    if (Array.isArray(entries) && entries.length > 0) {
      const byID = new Map<string, RawPaneInfo>();
      for (const pane of panes) {
        if (typeof pane.pane_id === "string" && pane.pane_id !== "") byID.set(pane.pane_id, pane);
      }
      for (const item of entries) {
        const entry = item as { paneID?: unknown; label?: unknown } | null;
        const paneID = typeof entry?.paneID === "string" ? entry.paneID : "";
        const savedLabel = typeof entry?.label === "string" ? entry.label.trim() : "";
        if (!paneID || !savedLabel) continue;
        const pane = byID.get(paneID);
        if (!pane || !isPlainTerminalPane(pane)) continue;
        if (typeof pane.label === "string" && pane.label.trim() !== "") continue;
        try {
          await ownerCall("pane.rename", { pane_id: paneID, label: savedLabel }, "pane_info", { link });
          pane.label = savedLabel;
        } catch (error) {
          console.warn(`terminals migration: rename pane ${paneID} to ${savedLabel}:`, error);
        }
      }
    }

    delete all[host];
    if (Object.keys(all).length === 0) {
      try { localStorage.removeItem(SAVED_TERMINALS_KEY); } catch (error) { console.warn("terminals migration: remove store:", error); }
    } else {
      try {
        localStorage.setItem(SAVED_TERMINALS_KEY, JSON.stringify(all));
      } catch (error) {
        console.warn("terminals migration: update store:", error);
        try { localStorage.removeItem(SAVED_TERMINALS_KEY); } catch {}
      }
    }
  })().finally(() => {
    if (migratingHosts.get(host) === task) migratingHosts.delete(host);
  });

  migratingHosts.set(host, task);
  return task;
}

export const terminalsDesk = {
  async terminals(machineID: string, session: string): Promise<TerminalList> {
    const link = boardLink(machineID, session);
    const panes = await listSessionPanes(link);
    if (panes === null) return { panes: [], supported: false };
    await migrateLegacyWebTerminals(link, panes);
    return { panes: plainTerminalPanes(panes), supported: true };
  },
  async renameTerminal(target: AgentTarget, label: string): Promise<void> {
    label = label.trim();
    if (label === "") throw new Error("terminal label is empty");
    const link = boardLink(target.machineID, target.session);
    await findSessionTerminal(link, target.paneID);
    await ownerCall("pane.rename", { pane_id: target.paneID, label }, "pane_info", { link });
  },
  async closeTerminal(target: AgentTarget): Promise<void> {
    const link = boardLink(target.machineID, target.session);
    await findSessionTerminal(link, target.paneID);
    await ownerCall("pane.close", { pane_id: target.paneID }, "ok", { link });
  },
} satisfies Partial<DeskFns>;
