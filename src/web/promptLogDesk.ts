// Prompt history (promptLog.ts) on the owner link's machine, as app/desk_prompt_log.go: herdr's
// prompt_log.list and prompt_log.mark_read under its "prompt_log" capability, which herdr's owner
// gate serves an owner's browser in chat scope too. A share's guest is refused them (herdr's guest
// gate), so a share reads a page with missingFeature and its clock stays hidden, as Go's guest
// link. Only the link's own machine: herdr routes a saved SSH machine by its alias for the
// desktop, and the browser has none (promptLog.ts reads machine "" alone, Desk.peers and
// Desk.machineStatuses being absent here). No prompt_log.changed stream: the owner link has no
// event subscription, and promptLog.ts reads again every 30 s, when the popover opens and after a
// mark.

import type { Desk as GoDesk, PromptLogListEntry, PromptLogPage } from "../mygo";
import { errorText } from "../errors";
import { grantKey } from "../grantKey";
import { HerdrAPIError } from "../webguest/errors";
import { ErrUnsupported } from "./engine";
import { currentLink } from "./link";
import { currentOwnerLink, onBoard, ownerCall, OwnerRefusedError, SESSION_CHANGED, type OwnerLink } from "./ownerLink";

import type { PlainService } from "./webBind";
type DeskFns = PlainService<typeof GoDesk>;

/** desk_prompt_log.go promptLogLimit: how many prompts one page asks for. */
export const PROMPT_LOG_LIMIT = 200;

const CAPABILITY = "prompt_log";

/** desk_prompt_log.go promptLogMissing: the herdr has no prompt log (ErrUnsupported: it doesn't
 *  advertise it, or GuestClient mapped its not knowing the method), says unsupported, or, here,
 *  refuses it to the owner's browser (owner_forbidden: a herdr whose owner gate predates it). */
export function promptLogMissing(error: unknown): boolean {
 return error instanceof ErrUnsupported || error instanceof OwnerRefusedError || (error instanceof HerdrAPIError && error.code === "unsupported");
}

/** Prompt history of another machine (Go's saved SSH machines): the browser has none to reach. */
function thisMachineOnly(machine: string) {
 if (machine !== "") throw new Error("Prompt history of other machines isn't available in the browser.");
}

/** desk_prompt_log.go promptLogClient: the owner link whose board machineID and session name, or
 *  null with the page a share answers (missingFeature). Another board is SESSION_CHANGED. */
function promptLogLink(machineID: string, session: string): { link: OwnerLink | null; page: PromptLogPage } {
 const page: PromptLogPage = { machineID, session, entries: [], open: 0, unread: 0, revision: 0 };
 const owner = currentOwnerLink();
 if (owner !== null) {
  if (!onBoard(owner.board, machineID, session)) throw new Error(SESSION_CHANGED);
  return { link: owner, page };
 }
 const share = currentLink();
 if (share === null) throw new Error("not connected");
 if (!onBoard("guest:" + grantKey(share.access), machineID, session)) throw new Error(SESSION_CHANGED);
 return { link: null, page: { ...page, missingFeature: true } };
}

/** An answer read on link is the page's only while link is still the open one (Go's
 *  currentLocked): another machine opened meanwhile is SESSION_CHANGED. */
function stillOpen(link: OwnerLink) {
 if (currentOwnerLink() !== link) throw new Error(SESSION_CHANGED);
}

interface PromptLogList {
 entries?: PromptLogListEntry[] | null;
 open: number;
 unread: number;
 revision: number;
 next_before_id?: string | null;
}

export const promptLogDesk = {
 /** PromptLog: one page of the link machine's log, newest first (before "": the newest, else those
  *  older than a page's nextBeforeID), with guests' prompts when includeGuests. A log that can't be
  *  read answers error, and missingFeature when the herdr has none for this browser. */
 async promptLog(machineID: string, session: string, machine: string, includeGuests: boolean, before: string): Promise<PromptLogPage> {
  const { link, page } = promptLogLink(machineID, session);
  if (link === null) return page;
  thisMachineOnly(machine);
  const params: { include_guests?: true; limit: number; before_id?: string } = { limit: PROMPT_LOG_LIMIT };
  if (includeGuests) params.include_guests = true;
  if (before !== "") params.before_id = before;
  let res: PromptLogList;
  try {
   res = await ownerCall<PromptLogList>("prompt_log.list", params, "prompt_log_list", { capability: CAPABILITY, link });
  } catch (error) {
   stillOpen(link);
   page.error = errorText(error);
   if (promptLogMissing(error)) page.missingFeature = true;
   return page;
  }
  stillOpen(link);
  page.entries = res.entries ?? []; page.open = res.open; page.unread = res.unread; page.revision = res.revision;
  if (res.next_before_id) page.nextBeforeID = res.next_before_id;
  return page;
 },

 /** PromptLogMarkRead: the finished prompts ids read, or every one when all, on the link's machine
  *  for the board machineID's session. A share has no prompt history to mark. */
 async promptLogMarkRead(machineID: string, session: string, machine: string, ids: string[], all: boolean): Promise<void> {
  const { link } = promptLogLink(machineID, session);
  if (link === null) throw new Error("this herdr has no prompt history");
  thisMachineOnly(machine);
  const params: { ids?: string[]; all?: true } = {};
  if (ids.length) params.ids = ids;
  if (all) params.all = true;
  await ownerCall("prompt_log.mark_read", params, "prompt_log_marked_read", { capability: CAPABILITY, link });
 },
} satisfies Partial<DeskFns>;
