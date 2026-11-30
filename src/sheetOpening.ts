// One opening of an agent sheet (Rename, Restart, Swap, Avatar…, the Topics switch, Switch harness):
// the page opens one with the menu's request (the event's payload, with the browser menu's
// SheetSelection in its `sheet`), and makes every Desk call of that dialog through the opening's
// own methods, already bound to its agent. It shows its dialog only if show() still says yes,
// starts it when its action begins (confirmed), and releases it when the dialog closes or is
// cancelled.
//
// Two ways one opening replaces another of the same sheet (kind and agent), kept apart:
// - a newer menu SELECTION replaces an older opening that hasn't shown its dialog yet (its lookups
//   before the dialog, Switch harness's): those lookups end, and show() says no, checked once more
//   right before the dialog shows;
// - the RESULT of an action belongs to the opening that started it (confirmed): a later one started
//   takes it over, and the older's result no longer counts; a selection alone, or one cancelled,
//   takes nothing (the Topics switch's banner stays with the restart under way).
// An opening that has lost its result publishes nothing, whatever else is true: its calls end as
// superseded (which the page keeps quiet about) even once its machine changed too. Only one that
// still owns its result reports its machine changing (the stale error, which the sheet shows).
//
// The desktop's Desk needs no machine binding (its sheets act on the one machine Go has open): its
// opening calls the Desk it is given, and Go's runAgentAction checks the menu's origin. The page's
// connection can still change under an opening whose lookups have no origin (Switch harness's
// accounts, then the agent): an opening is therefore also bound to the connection lifetime it was
// opened in (endSheetOpenings, called when the connection or its session changes): once that ends it
// asks nothing more of the Desk (SheetStaleError) and show() says no. The browser Desk
// (web/agentActionsDesk.ts) puts its own openings in place, bound to the machine its selection was
// made on.

import type { AgentActionOrigin, AvatarChoice, Desk, TopicsSwitched } from "./mygo";
import { SheetStaleError } from "./agentActionsModel";

/** A menu's choice of a sheet of kind for the agent paneID, made by the browser's menu
 *  (web/agentActionsDesk.ts, its own subclass) and carried in the event it sends. A plain object of
 *  the same shape is not one. The desktop's events carry none. */
export abstract class SheetSelection {
  private declare readonly selection: never;
  protected constructor(readonly kind: string, readonly paneID: string) {}
}

/** A sheet's request as the page receives it: the event's payload, and in the browser the
 *  selection its menu made (web/events.ts BrowserPayloads; a copy of the payload carries it too).
 *  The desktop's carry none. */
export interface SheetRequest {
  readonly paneID: string;
  readonly sheet?: SheetSelection | null;
  /** Desktop menu's connection/session identity. Browser sheet selections bind their own link. */
  readonly origin?: AgentActionOrigin | null;
}

type DeskFns = typeof Desk;
/** The Desk calls a sheet makes. */
export type SheetDesk = Pick<DeskFns, "renameAgent" | "setAgentAvatar" | "topicsSetEnabled" | "transferAccounts"
  | "transferAgentInfo" | "runAgentAction">;

export interface SheetOpening {
  /** Whether the dialog may show now: no once a newer selection of this sheet replaced it. */
  show(): boolean;
  /** The sheet's action begins (confirmed): this opening now owns its sheet's result. */
  start(): void;
  /** The sheet closed or was cancelled: nothing more comes from it. */
  release(): void;
  renameAgent(name: string): Promise<string>;
  restartAgent(accountID: string): Promise<void>;
  setAgentAvatar(c: AvatarChoice): Promise<void>;
  topicsSetEnabled(enabled: boolean, whenIdle?: boolean): Promise<TopicsSwitched>;
  transferAccounts(): Promise<string>;
  transferAgentInfo(terminalID: string): Promise<string>;
  prepareSessionTransfer(to: string, accountID: string): Promise<string>;
  confirmSessionTransfer(to: string, accountID: string, transferID: string): Promise<string>;
}

export interface SheetOpenings {
  /** The opening of a sheet of kind for request (the menu event's payload). */
  open(desk: SheetDesk, kind: string, request: SheetRequest): SheetOpening;
}

/** The connection lifetime desktop openings are opened in; a new one replaces it when it ends. */
let lifetime = {};

/** The page's connection (or its session) changed: every desktop opening made so far is stale. */
export function endSheetOpenings(): void { lifetime = {}; }

/** The desktop's openings, every call made through the Desk the page passes in. */
export const desktopOpenings: SheetOpenings = {
  open: (desk, _kind, { paneID, origin }) => {
    const mine = lifetime;
    const live = () => mine === lifetime;
    const call = <T>(run: () => Promise<T>): Promise<T> => live() ? run() : Promise.reject(new SheetStaleError());
    const act = (command: Parameters<DeskFns["runAgentAction"]>[2]) => call(() => desk.runAgentAction(paneID, origin ?? null, command));
    return {
      show: live, start() {}, release() {},
      renameAgent: (name) => call(() => desk.renameAgent(paneID, name)),
      restartAgent: async (accountID) => { await act({ kind: "restart", accountID }); },
      setAgentAvatar: (c) => call(() => desk.setAgentAvatar(paneID, c)),
      topicsSetEnabled: (enabled, whenIdle = false) => call(() => desk.topicsSetEnabled(paneID, enabled, whenIdle)),
      transferAccounts: () => call(() => desk.transferAccounts()),
      transferAgentInfo: (terminalID) => call(() => desk.transferAgentInfo(paneID, terminalID)),
      prepareSessionTransfer: (to, accountID) => act({ kind: "transfer-prepare", to, accountID }),
      confirmSessionTransfer: (to, accountID, transferID) => act({ kind: "transfer-confirm", to, accountID, transferID }),
    };
  },
};
let openings = desktopOpenings;

/** For the browser Desk only: its openings, in place of the desktop's. */
export function setSheetOpenings(o: SheetOpenings): void { openings = o; }

/** The opening of a sheet of kind for the menu request that asked for it. */
export function openSheet(desk: SheetDesk, kind: string, request: SheetRequest): SheetOpening {
  return openings.open(desk, kind, request);
}
