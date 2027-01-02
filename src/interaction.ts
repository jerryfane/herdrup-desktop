import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { TerminalPrediction } from "./terminalPrediction";
import terminalTheme from "../third_party/herdrup/terminal-theme.json";
import { loadTerminalSymbols, terminalFontFamily } from "./terminalFont";
import { openGuestShare } from "./guestShare";
import { openAvatarSheet } from "./agentActions";
import "@xterm/xterm/css/xterm.css";
import "./interaction.css";
import "./chatBoard.css";
import { agentMascot, agentRowSignature, clock, isAgentRow, isOwnSent, renderAgentMessages, rowsFrom, type AgentMessageView, type ChatHold } from "./agentMessages";
import { ChatStatus } from "./chatStatus";
import { avatarFace } from "./avatars";
import { initialTile } from "./faces";
import "./promptLog.css";
import { sitesNeedApp } from "./liveBrowser";
import { Desk, events } from "./mygo";
import type { AgentTarget, AgentTopicSuggestionInfo, PromptLogListEntry, AgentView, BoardUpdate, GramAttachment, GuestChat, PaneAction, PromptSendOutcome, Row, TerminalEvent, TopicsUpdate } from "./mygo";
import { initialHibernationState, isPaneWakingError, isTranscriptUnsupportedError, reduceHibernation, sleepingBanner, sleepingStatusLabel, type HibernationState } from "./hibernation";
import { voiceTellComposer } from "./voiceCommand";
import { closeWriter, ComposerEditor, composerEnterSends, composerGlyph, composerLines, SavedPromptsMenu, composerAttachment, composerFileDrop, composerClipboardPaste } from "./composer";
import { COMPOSER_LINE, COMPOSER_TEXT_PITCH } from "./composerMetrics";
import { composerExpanded } from "./gramModel";
import { ConversationColumn } from "./conversationColumn";
import { ComposerDictation } from "./dictation";
import { ChatListenPlayer, createListenButton } from "./chatListenPlayer";
import { initReplyListenerSettings, replyListener } from "./replyListener";
import { canListenInEnvironment } from "./browserSpeech";
import { inlineMarkdown, markdown, readableMarkdown } from "./chatMarkdown";
import { type ReplyImageLoader, THUMBNAIL_MAX_PX, webImageFromHost } from "./chatReplyImage";
import { openLink } from "./notices";
import { findPattern, markMatches, openToMatch } from "./chatFind";
import { applyOriginUpdates, bytes, chatDayLabel, chatDuration, chatReceipt, ciCheckIsCold, ciCheckIsFinished, ciCheckRow, ciCheckSheetTitle, ciChecksSummary, ciJobRow, currentPlan, cursorExpired, describeCiCheck, liveWorkSteps, MAX_TERMINAL_INPUT_BYTES, mergeOlder, mergeTranscript, readLive, remainingDraft, reviewIsFinished, reviewRow, reviewSheetTitle, reviewsSummary, rowShown, runningCommandPreview, subagentRow, subagentsSummary, TerminalSequence } from "./interactionModel";
import { arrivalGlide, arrivedRows, chatMoves, enterAddedText, enterRows, glideToEnd, movedByReader } from "./chatMotion";
import { ChatTail, disclosures, drawnRows, openDisclosures, workingDots } from "./chatTail";
import { placeRows } from "./placeRows";
import { relayRow } from "./chatRelay";
import { composerDrafts, unsentLine, type ComposerView, type DraftSend, type PaneDraft } from "./composerDraft";
import { canAnswer, chooser, guestQuestion, opensAgentDetails, opensOwnerDetails, refusesResize, typesInTerminal, waitingForOwner, withheldFromCaller } from "./guestAnswersModel";
import { isMcpGuestEntry, parseTranscriptPage, promptSender } from "./guestMessageModel";
import { mcpAppNames, renderGuestMessage } from "./guestMessage";
import { applyHostGridViewport, resetHostGridViewport, scrollHostGridCursorIntoView } from "./hostGridViewport";
import { CHAT_POLL_IDLE_MS, CHAT_POLL_OWNER_MS, CHAT_SEND_FOLLOW_MS, ColdCiPollBudget, isDocumentHidden, isRelayRateLimited, outgoingReceipt, outgoingTextMatches, reconcileOutgoing, RELAY_RECONNECTING, selectChatPollDelay, sendShown, type ColdCiSnapshot, type Outgoing } from "./chatPoll";
import { connectionOfView, guestPausedPage, guestSendFailure, isGuestPaused, type GuestPausedPage } from "./guestPaused";
import type { GuestQuestion, Viewer } from "./guestAnswersModel";
import { ASK_FOCUS, ASK_FOCUS_ATTR, AskRecoveryFocus, animateAskFormStep, askFormAnswered, askFormCard, askFormState, captureAskCardFocus, draftAnswers, restoreAskCardFocus, type AnswerCredit, type AskCardFocus, type AskFormState } from "./askFormCard";
import type { AskForm, AskFormAnswer, AskFormStatus, FieldValue } from "./askFormModel";
import type { ByteFrame, ChatRow, ComposerReceipt, Entry, PlanItem, TranscriptCiCheck, TranscriptPage, TranscriptReview, TranscriptSubagent, TranscriptWorking, WorkRow } from "./interactionModel";
import { beginChatWriteAll, commitChatWrite, forgetChatsOnIdle, observeAccountChatState, recallChat, seedAccountChatState, type ChatMemoryScope, type ChatWriteTokenSnapshot } from "./chatMemory";
import { forgetScreens, recallScreen, rememberScreen } from "./terminalMemory";
import { drawnStart, firstDrawnIndex, pendingCardShown, revealedAbove, revealedFrom, slidWindow, TOP_SLOP, topAction, windowStarting, type OlderLoad } from "./chatWindow";
import { recordOwnerSend } from "./starPrompt";
import { HISTORY_ROWS, prependTerminalHistory, writeResetHistory } from "./terminalHistory";
import { animateHeight, easeOut, motionMode, motionSeconds, setPillVisible, SPEC } from "./motion";
import { changeTextSize, onTextSizeChanged, textSize, type TextSurface } from "./textSize";
import { changeChatShowDetails, changeFoldAgentMessages, chatShowDetails, defaultChatMode, foldAgentMessages, keepChatToolsOpen, onChatShowDetailsChanged, onFoldAgentMessagesChanged, type ChatMode } from "./chatPreference";
import { jobWords, noticeWords } from "./chatJob";
import { jobMark, renderJobTimeline, rowHolding, transcriptRows } from "./jobTimeline";
import { renderHelperTeam } from "./helperTeam";
import { renderPlanTopics } from "./planTopics";
import { isStepFailed, liveStepLabel, liveWorkLabel, shouldHideWorkingFooter, summarizeWorkSteps, unshownWorking } from "./activityWords";
import { TopicsPane, type TopicComposer } from "./topicsView";
import { CHAT_RECOVERY_INTERVAL_MS, chatAvailableFor, chatHarness, choiceOf, externalChatHarness, foldKey, inboxVisible, mayNavigate, nextTopicsOffer, ompHarness, picked, resolvedChoice, sendNote, topicsShown, withSidebar, type PageChoice, type TopicsOffer } from "./topicsModel";
import { openModal, sheetShell } from "./overlay";
import { carriedText, dismissedText, inboxRows, settledLine, suggestionFromEntry, suggestionTitle, yieldSettled, type ChatSuggestion, type Settled, type SuggestionRow } from "./topicSuggestionsModel";
import chatTextIcon from "../third_party/phosphor/web/chat-text.svg?url";
import envelopeIcon from "../third_party/phosphor/web/envelope.svg?url";
import lightbulbIcon from "../third_party/phosphor/web/lightbulb.svg?url";
import bellSlashIcon from "../third_party/phosphor/web/bell-slash.svg?url";
import arrowDownIcon from "../third_party/phosphor/web/arrow-down.svg?url";
import arrowUpIcon from "../third_party/phosphor/regular/arrow-up.svg?url";
import { drawnTurns, hasPreviousMine, isMine, nextPreviousMine, PromptSeeker, type OlderPage, type OpenedPrompt } from "./chatJumpMine";
import { agentPromptAge, agentPromptSubtitle, buildAgentPromptHistory } from "./agentPromptHistoryModel";
import { createPromptHistoryClockButton, openPromptHistoryDialog, renderPromptHistoryFrame, setPromptHistoryFocusKey } from "./promptHistorySurface";
import { promptLogButton, removePromptLogButton } from "./promptLog";
import { showNewTerminal } from "./create";
import { refreshTerminals, terminalsSupported } from "./terminals";
import stopCircleIcon from "../third_party/phosphor/web/stop-circle-bold.svg?url";
import warningCircleIcon from "../third_party/phosphor/web/warning-circle-bold.svg?url";
import { errorText, herdrErrorCode } from "./errors";
import { SlashCommands } from "./slashCommands";
import { SignIn } from "./signIn";
import { linkOpener } from "./linkOpener";
import { chatSkeleton } from "./skeleton";
import { parseAttachmentPrompt, type PromptFile } from "./chatAttachments";
import { parseCommentPrompt, renderCommentBubble } from "./chatCommentDisplay";
import { reconcileCommentAttachments } from "./commentModeModel";
import { forgetAttachmentImages, renderAttachmentStrip, syncAttachmentStripFind } from "./chatAttachmentStrip";
import { cachedGitmootMessage, forgetGitmootMessages, loadGitmootMessage, openGitmootNoteSheet } from "./gitmootNote";
import { appleSymbols, webGuest } from "./platform";
import { ChatTools, discardPanel, hadKeyboardInput, type KeptPanel } from "./chatTools";
import { defaultToolMemory as toolMemory, onToolMemoryForgotten, removeToolMemoryMachine } from "./chatToolsMemory";
import { agentToolKey, ChatToolRouter, type PaneToolRequest } from "./chatToolsModel";
import { ChatToolTerminals } from "./chatToolTerminals";
import { isMyGo } from "mygo-runtime";
import {
 attachReplyFileCards,
 classifyChatFileKind,
 createInlinePageController,
 linkChatFiles,
 namedChatFile,
 openInlinePageViewer,
 setActiveChatFileToken,
 type ChatFile,
 type ChatFileKind,
 type InlinePageController,
} from "./chatFiles";
import { deskOffers, promptLogOffered, sharesAgent } from "./shellModel";
import { grantKey } from "./grantKey";
import { spinner } from "./spinner";
import { blobToBase64 } from "./base64";
import { tooltip } from "./tooltip";
import { menuSelectionReader } from "./selectionCopy";

const noteStyles: Record<string, { label: string; symbol: string; icon?: string }> = {
 gitmoot: { label: "Gitmoot", symbol: "envelope", icon: envelopeIcon },
 advisor: { label: "Advisor", symbol: "lightbulb", icon: lightbulbIcon },
};
/** A board card's heading: "Checks" and what it says in short. Without a name the summary alone. */
function headingWords(name: string, summary: string): Node[] {
 return name ? [el("b", "", name), document.createTextNode(` ${summary}`)] : [document.createTextNode(summary)];
}
/** Why a question's answer (or Dismiss) was refused, shown on its card. */
type AnswerProblem = {
 askID: string;
 message: string;
 offersTerminal: boolean;
 /** True when submitting can be retried from the chat; false for terminal-only refusals
  *  (ask_unsupported, ask_form_moved, terminal hand-offs) or non-submit failures (dismiss). */
 retryable: boolean;
 /** Legacy single-select ask: the option whose submission failed, so Retry re-sends it. */
 retryOption?: string;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string) {
 const node = document.createElement(tag); node.className = cls; if (text !== undefined) node.textContent = text; return node;
}
function button(text: string, action: () => void) {
 const b = el("button", "", text); b.type = "button"; b.onclick = action; return b;
}
/** JumpToLatestButton (JumpToLatestButton.swift:6-27): the 44 pt circle with an 18 pt medium
 *  arrow.down, bottom-centre over the chat or the terminal, shown only away from the tail. The
 *  chat's up arrow to the owner's previous message is the same button with arrow.up. */
function jumpToLatestButton(className: string, label: string, action: () => void, sf = "arrow.down", glyph = arrowDownIcon) {
 const jump = button("", action);
 jump.className = `${className} glass glass-control glass-pill`; jump.hidden = true;
 jump.setAttribute("data-glass-lens", "");
 jump.setAttribute("aria-label", label); tooltip(jump, label);
 if (appleSymbols()) void symbol(sf, 18, "medium").then(icon => jump.replaceChildren(icon));
 else {
  const icon = el("span", "jump-latest-glyph"); icon.style.setProperty("--jump-glyph", `url("${glyph}")`);
  jump.replaceChildren(icon);
 }
 return jump;
}
/** A chat glyph: the SF Symbol on a Mac; elsewhere its Phosphor stand-in, or `fallback`
 *  drawn as a mask where the desktop has none. */
function chatGlyph(sf: string, size: number, fallback?: string): HTMLElement {
 const slot = el("span", "chat-attachments-glyph"); slot.setAttribute("aria-hidden", "true");
 if (fallback && !appleSymbols()) { const mask = el("span", "chat-plan-fallback"); mask.style.setProperty("--plan-icon", `url("${fallback}")`); mask.style.width = mask.style.height = `${size}px`; slot.append(mask); }
 else void symbol(sf, size, "medium").then(icon => slot.replaceChildren(icon));
 return slot;
}
/** The terminal's visible rows as plain text. */
function screenText(term: Terminal): string {
 const buffer = term.buffer.active, lines: string[] = [];
 for (let y = buffer.viewportY; y < buffer.viewportY + term.rows; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
 return lines.join("\n");
}
let root: HTMLElement;
let symbol: (name: string, size: number, weight: string) => Promise<HTMLElement>;
const modeChoices = new Map<string, PageChoice>();
const toolRouter = new ChatToolRouter();
/** Side panels of closed chats whose pages run on, by agent (agentToolKey), the newest last. They
 *  stay in `root`, hidden. */
const keptPanels = new Map<string, KeptPanel>();
const MAX_KEPT_PANELS = 3;
function keepPanel(key: string, panel: KeptPanel) {
 if (!toolMemory.get(key)) { discardPanel(panel); return; }
 const older = keptPanels.get(key);
 if (older) { keptPanels.delete(key); discardPanel(older); }
 keptPanels.set(key, panel);
 for (const [oldest, old] of keptPanels) {
  if (keptPanels.size <= MAX_KEPT_PANELS) break;
  keptPanels.delete(oldest); discardPanel(old);
 }
}
/** Ends the pages that run on in closed chats: all of them once the machine is left, else those
 *  whose panel is no longer remembered (a share that ended). */
export function discardKeptPages(all = true) {
 for (const [key, panel] of keptPanels) {
  if (!all && toolMemory.get(key)) continue;
  keptPanels.delete(key); discardPanel(panel);
 }
}
onToolMemoryForgotten(() => discardKeptPages(false));
/** Empties the page but for the kept panels, which only hide. */
function clearRoot() {
 const kept = new Set<Element>([...keptPanels.values()].map(panel => panel.element));
 for (const child of [...root.children]) {
  if (!kept.has(child)) { child.remove(); continue; }
  (child as HTMLElement).hidden = true;
  child.className = "chat-tools-kept";
 }
}
let current: Detail | null = null;
let opening: Promise<void> = Promise.resolve();
let selectionChanged: ((target: AgentTarget | null) => void) | undefined;
let openVoiceSettings: (() => void) | undefined;
export function initInteraction(detail: HTMLElement, renderSymbol: typeof symbol, onSelectionChanged: (target: AgentTarget | null) => void, onOpenVoiceSettings?: () => void) {
 symbol = renderSymbol;
 selectionChanged = onSelectionChanged;
 openVoiceSettings = onOpenVoiceSettings;
 root = el("section", "agent-detail"); root.hidden = true; detail.append(root);
 root.addEventListener("animationend", event => { if (event.target === root) root.classList.remove("opening"); });
 events.terminalChanged.on(e => {
  if (!current) return;
  if (current.view?.token === e.token) current.frame(e);
  else current.handleToolTerminalEvent(e);
 });
 events.paneAttachments.on(event => {
  if (current?.token !== event.token || current.disposed) return;
  current.applyAttachments(event.files, event.note, event.scope);
 });
 events.chatMenu.on(event => { void current?.chooseMessageAction(event.id, event.item); });
 events.topicsChanged.on(update => { if (current?.token === update.token && !current.disposed) current.applyTopics(update); });
 events.agentScopeDirs.on(update => { if (current?.token === update.token && !current.disposed) current.applyScopeDirs(update.scopeDirs ?? []); });
 events.promptSendSettled.on(outcome => { if (current?.token === outcome.token && !current.disposed) current.applyPromptSendSettled(outcome); });
 events.paneActionChosen.on(event => { if (current?.view?.paneID === event.paneID && !current.disposed) current.choosePaneAction(event); });
 events.paneToolRequested.on(event => {
  const activeAgentKey = current?.agentToolKey() ?? null;
  const chatOnScreen = !!current && current.isChatOnScreen();
  const outcome = toolRouter.route(event, { machineID: event.machineID, session: event.session }, {
   capable: true,
   activeAgentKey,
   chatOnScreen,
  });
  if (outcome.kind === "open_now" && current) current.applyToolRequest(outcome.request);
 });
 events.agentFilesChanged.on(event => {
  if (!current || current.disposed || !current.view) return;
  if (current.view.paneID !== event.paneID) return;
  if (event.machineID && current.target.machineID !== event.machineID) return;
  current.refreshAgentFiles();
 });
 // The macOS menu bar's View > Refresh: ⌘R that WKWebView kept from the page (tray.go menuBar).
 events.refreshChosen.on(() => { refreshInteraction(); });
 void Desk.accountState().then(s => { if (s && typeof s.signedIn === "boolean") seedAccountChatState(s.signedIn); }, () => undefined);
 events.accountChanged.on(s => { observeAccountChatState(s.signedIn); });
 events.accountDeleted.on(r => { if (r.deleted) observeAccountChatState(false); });
 events.stateChanged.on(state => {
  // Chats and terminal screens remembered in RAM end with the connection ("idle").
  // Panel tool memory persists across restarts and plain disconnects; it is forgotten on
  // machine removal, guest share end/leave, or account sign-out/deletion.
 if (state.phase === "idle") { forgetChatsOnIdle(); forgetScreens(); forgetAttachmentImages(); forgetGitmootMessages(); toolRouter.clear(); }
 if (state.guest?.availability === "lost" && state.guest.access) {
  const lostID = state.guest.ownerScope !== undefined
   ? `owner:${state.guest.access.endpoint.hostID}`
   : `guest:${grantKey(state.guest.access)}`;
  removeToolMemoryMachine(lostID);
 }
 const view = current?.view, access = state.guest?.access;
  // A guest's share or a web owner's machine (connectionOfView): the page's own connection only.
  if (!current || !view?.guest || !connectionOfView(current.target.machineID, access)) return;
  // A web owner's plain terminal opens under a terminal-scope grant only (desk.ts openTerminalView):
  // a renewal to another scope closes it, and its row offers Forget (terminals.ts).
  const scope = state.guest?.ownerScope;
  if (current.plainTerminal && scope !== undefined && scope !== "terminal") { closeInteraction(); document.getElementById("select")!.hidden = false; return; }
  // A web owner's scope, as the newest session was admitted under (a renewal can change it).
  current.applyOwnerScope(state.guest?.ownerScope);
  current.applyTerminalTyping(typesInTerminal(view, state.guest));
  // A web owner's plain terminal is no agent: no Gram with it (desk.ts openTerminalView).
  view.guestGram = !current.plainTerminal && !!state.guest?.features.gram;
  current.syncAttachButton();
  if (current.guestGramButton) current.guestGramButton.hidden = !view.guestGram;
  if (current.guestModes) current.guestModes.hidden = !current.guestChat && !view.guestGram;
  // The relay refuses this network's connects for now (429): the page stays and says so until
  // a list goes through (desk_guest.go runGuest), without erasing active send receipts.
  if (state.guest?.availability === "reconnecting") current.setConnectionStatus(RELAY_RECONNECTING);
  else if (!current.reconnecting && current.connectionStatus === RELAY_RECONNECTING) current.setConnectionStatus("");
  // Paused or running again once a list goes through (desk_guest.go runGuest); offline, lost and
  // reconnecting leave the page as it was.
  if (!current.reconnecting && state.phase === "connected" && state.guest?.availability !== "reconnecting") current.applyGuestAvailability(state.guest?.availability);
 });
 onTextSizeChanged(() => current?.resizeText());
 onChatShowDetailsChanged(() => current?.refreshShowDetails());
 onFoldAgentMessagesChanged(() => current?.refreshShowDetails());
 window.addEventListener("keydown", event => {
  if (!current || root.hidden) return;
  if ((event.metaKey || event.ctrlKey) && !event.altKey && ["=", "+", "-", "0"].includes(event.key)) {
   event.preventDefault(); event.stopPropagation();
   current.changeTextSize("terminal", event.key === "0" ? "reset" : event.key === "-" ? -1 : 1);
   return;
  }
  // ⌥⌘T (Ctrl+Alt+T off the Mac) is the Topics toggle, the button's own route: the sidebar slides
  // in or out of Chat, and from Terminal it brings Chat back with the sidebar open; the key held
  // down toggles once.
  const fold = foldKey(event, current.topicsAvailable());
  if (fold) { event.preventDefault(); event.stopPropagation(); if (fold === "toggle") void current.toggleSidebar(); }
  // Escape closes Find from anywhere in the page, the terminal included; a focused surface
  // outside the page keeps its own Escape (the sidebar's resizer resets its width, #950).
  if (event.key === "Escape" && current.findOpen) {
   const focus = document.activeElement;
   if (!focus || focus === document.body || root.contains(focus)) { event.preventDefault(); event.stopPropagation(); current.toggleFind(false); }
  }
 }, true);
 if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => current?.onVisibilityChange());
 }
 if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("focus", () => current?.onWindowFocus());
 }
}
export function interactionVisible() { return current !== null; }
/** Whether an agent's page is currently open and drawn (not hidden behind Gram, Settings, or host home). */
export function interactionShowing(): boolean { return current !== null && !root.hidden; }
/** Whether the open agent page is suspended while the connection automatically reconnects. */
export function interactionReconnecting(): boolean { return !!current?.reconnecting; }
/** Keeps the open agent page visible with a neutral "Reconnecting…" state while stopping its
 *  streams and disabling sending until the connection returns. */
export function suspendInteractionForReconnect(): { target: AgentTarget; plainTerminal: boolean } | null {
 if (!current || current.disposed) return null;
 current.suspendForReconnect();
 return { target: current.target, plainTerminal: current.plainTerminal };
}
/** ⌘F (Ctrl+F off the Mac) routed here by the shell (main.ts): opens Chat/Terminal Find when
 *  shown and not on Topics (Topics has no header Find bar). */
export function openInteractionFind(): boolean {
 if (!current || root.hidden || current.topicOpen) return false;
 current.toggleFind(true);
 return true;
}
/** The agent whose Chat the page shows: an agent's page (not a plain terminal's) on Chat, the
 *  page not hidden; null otherwise. Prompt history marks its replies read (promptLog.ts), and
 *  only those the rendered transcript holds: `turns` draws none until a read of the chat has
 *  landed (a loading, timed-out or failed chat leaves them unread). */
export function shownChat(): (AgentTarget & { turns: (entry: PromptLogListEntry) => readonly string[] }) | null {
 const detail = current;
 // The one predicate (Detail.inboxVisible): a covering topic or draft, or a sidebar out over the
 // conversation, leaves the Inbox's replies off screen.
 if (!detail || !detail.inboxVisible(!!root.hidden)) return null;
 return { ...detail.target, turns: entry => detail.shownTurns(entry) };
}
let shownChatListener = () => {};
/** listener runs whenever what shownChat answers may have changed. */
export function onShownChatChanged(listener: () => void) { shownChatListener = listener; }
/** ⌘R (Ctrl+R off the Mac) on the desktop, from the page's keydown (main.ts) or the macOS menu
 *  bar's View > Refresh (events.refreshChosen): the shown agent page's Refresh. False without one. */
export function refreshInteraction(): boolean {
 if (!current || root.hidden) return false;
 current.refresh();
 return true;
}
// A page still leaving (closing) stays drawn until its animation ends.
export function showInteraction(show: boolean) {
 const wasHidden = root?.hidden ?? true;
 if (root) root.hidden = !show || (!current && !closing);
 if (!show) { current?.dictation.stop(); current?.dismissChatSheets(); }
 else if (wasHidden) { current?.wakeChatPoll(); current?.consumePendingToolRequest(); }
 shownChatListener();
}
let closing: Animation | null = null;
/** Closes the agent page. `animated` (the back button) fades it out sliding 40 pt right, as
 *  herdrup does when frontID goes nil (HerdrApp.swift 3160-3179, .easeOut(duration: 0.26));
 *  the agent is disposed at once, only its last frame stays while it leaves. */
export function closeInteraction(animated = false) {
 const wasShown = !!current && !!root && !root.hidden;
 current?.dispose(); current = null;
 closing?.cancel(); closing = null;
 const seconds = animated && wasShown ? motionSeconds("page") : 0;
 if (root && seconds) {
  root.classList.remove("opening"); root.inert = true;
  const leaving = root.animate([{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(40px)" }],
   { duration: seconds * 1000, easing: getComputedStyle(document.documentElement).getPropertyValue("--motion-page-ease").trim() || "ease-out", fill: "forwards" });
  closing = leaving;
  leaving.onfinish = () => { if (closing !== leaving) return; closing = null; leaving.cancel(); root.inert = false; clearRoot(); root.hidden = true; };
 } else if (root) { root.inert = false; clearRoot(); root.hidden = true; }
 selectionChanged?.(null);
 shownChatListener();
}
/** The newest board, for what a page reads from it when it opens (the Inbox row's line). */
let lastBoard: BoardUpdate | null = null;
const boardFaces = new WeakMap<BoardUpdate, Map<string, Row>>();
/** An agent's picture from the board by its name, else the mascot its name always gets. */
function agentFace(name: string): HTMLElement {
 let rows = lastBoard ? boardFaces.get(lastBoard) : undefined;
 if (lastBoard && !rows) {
  rows = new Map(lastBoard.board.sections.flatMap(section => section.rows).map(row => [row.name || row.title, row]));
  boardFaces.set(lastBoard, rows);
 }
 const avatar = rows?.get(name)?.avatar;
 const mascot = () => avatarFace({ kind: "mascot", mascot: agentMascot(name) }, () => initialTile({ tint: 0, initial: name.charAt(0).toUpperCase() }));
 return avatar && avatar.kind !== "initial" ? avatarFace(avatar, mascot) : mascot();
}
/** What the agent's board row says it does: the Inbox row's line, for the board as it stands at
 *  mount and as it changes (one path for both). */
function boardActivity(board: BoardUpdate | null, target: AgentTarget): string {
 if (!board || board.machineID !== target.machineID || (board.session === "default" ? "" : board.session) !== target.session) return "";
 for (const section of board.board.sections) {
  const row = section.rows.find(row => row.id === target.paneID);
  if (row) return row.activity ?? "";
 }
 return "";
}
export function interactionBoard(board: BoardUpdate | null) {
 lastBoard = board;
 if (current && (!board || board.machineID !== current.target.machineID || (board.session === "default" ? "" : board.session) !== current.target.session)) closeInteraction();
 if (current?.view && board) {
  for (const section of board.board.sections) {
   const row = section.rows.find(row => row.id === current!.target.paneID);
   if (row) {
    const activity = row.activity ?? "";
    const [prevGroup, , prevSince] = current.shownStatus;
    const prevActivity = current.boardActivityText;
    current.boardActivityText = activity;
    const hibChanged = current.syncHibernation(!!row.hibernated, row.hibernatedSinceUnixMs, row.wakeError);
    current.requireSetup(row.setupRequired ?? "");
    current.updateStatus(section.key, section.label, row.statusSinceUnixMs);
    current.topics?.setInboxPreview(activity);
    if (prevGroup !== section.key || prevSince !== row.statusSinceUnixMs || prevActivity !== activity || hibChanged) {
     current.wakeChatPoll();
     current.wakeChatRecovery();
    }
   }
  }
 }
}
export interface SelectInteractionOptions {
 /** Focus the terminal when it opens (default true). False on automatic reconnect restore so
  *  mobile/Android does not pop up the software keyboard. */
 focus?: boolean;
 /** Slide-in animation when opening (default true). False when rebuilding an already-visible page. */
 animate?: boolean;
 /** Rebuild the Detail even when it is already open on the same target (after reconnect). */
 rebuild?: boolean;
}
/** `prompt`: prompt history's Open (promptLog.ts, through main.ts openAgent): once the page is
 *  open (an agent's, not a plain terminal's), it shows Chat at that prompt (Detail.revealPrompt).
 *  The chat reads that page's chat started before the press are told by number from the press,
 *  before the page opens: a page opened by the press has none, so its first read serves Open. */
export async function selectInteraction(target: AgentTarget, initialDraft?: string, plainTerminal = false, prompt?: OpenedPrompt, opts: SelectInteractionOptions = {}) {
 const samePage = current && current.plainTerminal === plainTerminal && JSON.stringify(current.target) === JSON.stringify(target);
 if (!opts.rebuild && current && samePage) {
  root.hidden = false; shownChatListener();
  // Suspended by a dropped connection: main.ts rebuilds this page once it returns (revealPendingAgent).
  if (current.reconnecting) return;
  // Shown already: its chat is not read again, only scrolled to the prompt.
  const shown = current, pressed = shown.chatPoll;
  await opening;
  if (prompt) revealPromptOn(shown, prompt, pressed);
  return;
 }
 const toolsDismissed = !!(samePage && current?.toolsDismissed);
 closeInteraction();
 const next = new Detail(target, initialDraft, plainTerminal, opts.focus !== false);
 next.toolsDismissed = toolsDismissed;
 current = next; root.hidden = false; shownChatListener();
 if (opts.animate !== false) {
  // HerdrApp.swift 3160-3179: opening an agent fades its page in from 40 pt to the right.
  root.classList.remove("opening"); void root.offsetWidth; root.classList.add("opening");
 } else {
  root.classList.remove("opening");
 }
 selectionChanged?.(target);
 opening = opening.then(async () => { if (!next.disposed) await next.open(); });
 await opening;
 if (prompt) revealPromptOn(next, prompt, 0);
}
/** The selected page shows Chat at prompt, unless another page replaced it meanwhile. `pressed`:
 *  its newest chat read started before the press (PromptSeeker.seek). */
function revealPromptOn(page: Detail, prompt: OpenedPrompt, pressed: number) {
 if (page === current && !page.disposed && !page.plainTerminal) void page.revealPrompt(prompt, pressed);
}
/** A voice command's "tell": the open page of target gets text in its composer after what it
 *  holds, as typing would, and sends it when `send` ("press enter") and the composer held nothing
 *  (voiceTellComposer). False when target's agent page is not the one open. */
export function fillComposer(target: AgentTarget, text: string, send: boolean): boolean {
 const page = current;
 if (!page || page.disposed || page.reconnecting || page.plainTerminal || JSON.stringify(page.target) !== JSON.stringify(target)) return false;
 const filled = voiceTellComposer(page.input.value, page.attachments.length, text, send);
 if (!filled) return true;
 page.input.value = filled.text; page.input.dispatchEvent(new Event("input")); page.input.focus();
 if (filled.send) void page.sendPrompt();
 return true;
}
export function terminalChanged(target: AgentTarget, label: string | null) {
 current?.handleToolTerminalChanged(target, label);
 if (!current?.plainTerminal || JSON.stringify(current.target) !== JSON.stringify(target)) return;
 if (label === null) { closeInteraction(); document.getElementById("select")!.hidden = false; return; }
 current.title.textContent = label;
 if (current.view) { current.view.name = label; current.view.heading = label; }
}
export function terminalsListUpdated(scope: { machineID: string; session: string }, snapshot: { panes: { paneID: string; label: string }[]; supported: boolean; error: unknown | null }) {
 current?.handleToolTerminalsUpdated(scope, snapshot);
}
/** Window for counting consecutive stream auto-reconnects before falling back to manual Refresh. */
const STREAM_RECONNECT_WINDOW_MS = 30_000;
/** Backoff delays (ms) for consecutive auto-reconnects; first attempt is immediate. */
const STREAM_RECONNECT_DELAYS_MS = [0, 500, 1_000, 2_000, 4_000] as const;
/** Maximum automatic stream reconnects per window when herdr ends a stream. */
const STREAM_RECONNECT_MAX_ATTEMPTS = STREAM_RECONNECT_DELAYS_MS.length;
/** Bounded buffer for keystrokes typed while the terminal is opening or reconnecting. */
const MAX_PENDING_TERMINAL_INPUT_BYTES = 4 * 1024;
/** How long a transient non-sticky terminal input warning stays visible before auto-clearing. */
const TERMINAL_INPUT_WARNING_MS = 6_000;
const INPUT_FAILED_RECONNECT_NOTE = "An earlier key send failed. Reconnect before sending again.";
const TERMINAL_WRITE_FAILED_NOTE = "An earlier key send failed. Check terminal before sending again.";
const TERMINAL_WRITE_DROPPED_NOTE = "An earlier terminal write did not finish cleanly — check Terminal before sending again.";
type TerminalStreamState =
 | { kind: "closed" }
 | { kind: "opening"; streamID: string; promise: Promise<void>; reconnecting: boolean; retiringStreamID?: string; retiringStreamEpoch?: number }
 | { kind: "ready"; streamID: string }
 | { kind: "reconnectScheduled"; timer: ReturnType<typeof setTimeout> }
 | { kind: "disconnected" };
type PaneMutationOutcome<T> =
 | { status: "completed"; value: T }
 | { status: "aborted"; reason: string | null };
type PaneMutationEntry =
 | {
    kind: "terminal";
    text: string;
    bytes: number;
    batches: number[];
    hasPaste: boolean;
    streamEpoch: number;
   }
 | {
    kind: "write";
    generation: number;
    streamEpoch: number;
    write: () => Promise<unknown>;
    resolve: (outcome: PaneMutationOutcome<unknown>) => void;
    reject: (error: unknown) => void;
   };
type PaneQueuePrune =
 | { mode: "teardown" }
 | { mode: "retireEpoch"; maxStreamEpoch: number; reason: string }
 | { mode: "dropBuffered"; reason: string };
type TerminalStatusKind = "" | "reconnect" | "warning" | "pasteRefused" | "asyncInputError";
/** Until when a footer text stays through a send's outcome. "send": it says why the newest message
 *  wasn't sent, until the next is. "stream": it says why the terminal stopped, until another stream
 *  opens (see `statusStays`). "": it doesn't stay. */
type StatusHold = "" | "send" | "stream";
const utf8Encoder = new TextEncoder();
/** How far a finger on the chat moves before it is the reader scrolling it (#824 review), not a
 *  tap's wobble. */
const TOUCH_SCROLL_PX = 4;
/** Stable rows under the first that the reader's place also notes (noteChatPlace): one of them
 *  still keeps the place when an older page rekeys the first (#835 review). */
const PLACE_FALLBACKS = 3;
/** The reader's place (#824, #825, #835, #852 reviews), as the chat last stood (noteChatPlace).
 *  `session` and `history`: the session and the history (historyEpoch) it was noted in. `rows`:
 *  the keys of the rows it is kept by and their tops less the view's top, the first reaching into
 *  the view, then up to PLACE_FALLBACKS stable rows under it. `end`: where the transcript's rows
 *  end, less the view's top (chatContentEnd). `work`, true on the first row only when it is a work
 *  group reaching into the view or under its top. Its key, the first entry of its run when noted,
 *  is the one entry remembered to find the group by once a merge rekeys it: the entry stays in the
 *  run (keepChatPlace's group bound, groupMoved; #884, #892, #900, #901 reviews). */
interface ChatPlace {
 session: string | null; history: number; rows: { id: string; top: number; work: boolean }[]; end: number;
 /** The row of an open group the view begins in: what grows above it in the same group moves it,
  *  not the group. It keeps the place while the group is open. */
 inside: { id: string; top: number } | null;
}
/** The rows an open group of agents' messages shows (`data-inside`: a row's own key), else none. */
function insideRows(row: HTMLElement): HTMLElement[] {
 const fold = row.querySelector<HTMLDetailsElement>(".chat-group");
 return fold?.open ? [...fold.children].filter((inner): inner is HTMLElement => inner instanceof HTMLElement && inner.dataset.inside !== undefined) : [];
}
/** Older transcript pages prompt history's Open loads looking for its prompt before it gives up
 *  and shows the chat's tail (PromptSeeker). */
const PROMPT_PAGES = 10;
/** Tracks one non-topic pane send with explicit outbox/transcript tracking, delivery receipt,
 *  and one-shot Press Enter dispatch state so rollovers, transient read errors, and stream
 *  reconnects stay unambiguous. */
interface PaneSendRecord {
 id: string;
 tracking: "outbox" | "matched" | "detached";
 receipt: "pending" | "needsEnter" | "unconfirmed" | "submitted";
 enterState: "none" | "queued" | "sending" | "sent";
 recoveryInvalidated: boolean;
 note: string;
}
class Detail {
 readonly token = crypto.randomUUID();
 view: AgentView | null = null;
 latestScopeDirs: string[] | null = null;
 disposed = false;
 mode: PageChoice["mode"] = "terminal";
 /** Topics' sidebar is out over the page's left edge (a Chat-only extra: Terminal has none). */
 sidebar = false;
 /** A topic's (or the draft's) conversation covers the Inbox chat: the chat's own composer,
  *  Find and note lines give way to the topic's. */
 topicOpen = false;
 /** The switch position asked for (modeChoices, else the Settings default); `mode` and `sidebar`
  *  are what it resolves to on this agent (topicsModel.ts resolvedChoice). */
 asked: PageChoice = { mode: "terminal", sidebar: false };
 chatAvailable = false;
 private lastGuestChat: GuestChat | null | undefined;
 private chatRecoveryNeeded = false;
 private chatRecoveryTimer: number | undefined;
 private chatRecoveryInFlight = false;
 private chatRecoveryDirty = false;
 private lastChatRecoveryAt = 0;
 private terminalTypedSinceFallback = false;
 /** The chat has the owner's up arrow (acceptChat). */
 jumpMine = false;
 /** The Chat check taken last failed (a ping error, no pong to say Chat is unsupported): the
  *  page stays on Terminal and Refresh asks again (#584). Set only as a check's answer is taken
  *  (acceptChat), so no Refresh retries before the page opened on the first (#587). */
 chatUnknown = false;
 /** An omp agent on a server with agent_topics; the page offers Topics once the agent answers
  *  its list (offered) or its session file holds topics (herdrup #745 topicsAvailable). */
 topicsCapable = false;
 topicTranscriptUnsupported = false;
 /** The host marks the owner's app turns `origin: "mine"` (capabilities.transcript_owner_origin:
  *  AgentView.transcriptOwnerOrigin, or an owner link's GuestChat): then only those are the
  *  owner's (isMine, drawnTurns, PromptSeeker). A guest's never is. */
 ownerOriginMarked = false;
 /** Host serves `agent.transcript.image` (`capabilities.transcript_images`, herdr#896). */
 transcriptImages = false;
 /** The host also fetches a reply's pictures from the web (`capabilities.transcript_web_images`). */
 transcriptWebImages = false;
 /** Host serves `gitmoot.message.show` (`capabilities.gitmoot_message_show`, herdr#943). Never true for guests. */
 gitmootMessageShow = false;
 /** "/" in the chat (slashCommands.ts): only for the owner's omp agent, on a host that serves it. */
 private slash: SlashCommands | null = null;
 /** The sign-in card of an omp agent (signIn.ts), and why the agent waits for one. */
 private signIn: SignIn | null = null;
 private setupRequired = "";
 topicsOffer: TopicsOffer = { offered: false, refused: false };
 topics: TopicsPane | null = null;
 /** The agent's open topic suggestions as its list reports them (herdrup #788): one shows in the
  *  Inbox at once, before its transcript entry lands. */
 listedSuggestions: AgentTopicSuggestionInfo[] = [];
 suggestionsServed = false;
 /** Suggestions this reader started or set aside, shown at once until the server says otherwise. */
 settledSuggestions = new Map<string, Settled>();
 /** The suggestion whose Start or Not now is on its way, and why the last one did not land. */
 suggestionBusy: string | null = null;
 suggestionProblem: { id: string; message: string } | null = null;
 generation = 0;
 title = el("strong");
 titleBlock = el("div", "pane-title-block");
 stateLine = el("div", "pane-state");
 stateAge = el("span", "pane-state-age");
 statusTimer: number | undefined;
 findBar = el("div", "pane-find glass glass-pill");
 toolbar: HTMLElement | null = null;
 findInput = el("input");
 findCount = el("span", "pane-find-count");
 findOpen = false;
 // Counts Find opening and closing: a pending up-arrow jump started under another count stops.
 findGeneration = 0;
 findToggle: HTMLButtonElement | null = null;
 findIndex = 0;
 findMatches: HTMLElement[][] = [];
 more: HTMLButtonElement | null = null;
 status = el("div", "interaction-status");
 /** Explicit non-send footer status message (errors, copy notices, terminal disconnects),
  *  independent from transient `connectionStatus`, `terminalStatus`, `chatError`, and pane send receipts (`statusSend`). */
 statusText = "";
 private statusHold: StatusHold = "";
 /** Subtle neutral status while the terminal is reconnecting or showing a non-sticky input warning. */
 terminalStatus = "";
 private terminalStatusKind: TerminalStatusKind = "";
 private terminalStatusSeq = 0;
 private terminalStatusTimer: number | undefined;
 /** Transient relay/connection backoff status (`RELAY_RECONNECTING`), independent from send receipts. */
 connectionStatus = "";
 /** The pane send record owning the current footer send notice / Press Enter button, or null. */
 statusSend: PaneSendRecord | null = null;
 /** Currently mounted inline Press Enter elements, reused across polls to keep clicks and focus intact. */
 private statusEnterMount: { send: PaneSendRecord; label: HTMLElement; button: HTMLButtonElement } | null = null;
 /** Last rendered plain status text when no Press Enter button is mounted, to avoid no-op DOM churn. */
 private statusRenderedText: string | null = null;
 /** The most recent non-topic pane send record, so a superseded queued Enter never writes CR for an older send. */
 latestPaneSend: PaneSendRecord | null = null;
 /** Live outbox-tracked pane sends keyed by outgoing entry ID. */
 paneSends = new Map<string, PaneSendRecord>();
 private verifyingSends = new Map<string, { record: PaneSendRecord; outgoingID: string | null; ownerSend: boolean }>();
 private earlyPromptOutcomes = new Map<string, PromptSendOutcome>();
 /** True after herdr expires the transcript cursor until a live newest-page reload succeeds and
  *  re-establishes a verified session boundary for inline Press Enter recovery. */
 private recoveryBaselineExpired = false;
 body = el("div", "interaction-body");
 column = new ConversationColumn(this.body, () => this.relayout());
 terminalSurface = el("div", "terminal-surface");
 private tools?: ChatTools;
 /** Whose panel `tools` is (agentToolKey), also once the chat is closed. */
 private toolsKey: string | null = null;
 private toolTerminals?: ChatToolTerminals;
 private toolsToggle?: HTMLButtonElement;
 private toolsOverlay = false;
 toolsDismissed = false;
 private suppressToolFocus = false;
 keyRow = el("div", "terminal-key-row");
 // A guest's question line above the composer (GuestPaneView.noteRow, GuestPaneView.swift:557-581).
 guestBanner = el("div", "guest-question-banner");
 // Menu keys go out one after another, in the order they were tapped (GuestPaneView.swift:57-58).
 menuKeyQueue: Promise<void> = Promise.resolve();
 // The guest's host keeps answers for the owner (a host older than guest answers): it withheld
 // `answerable` from a question the buttons could answer, or refused a guest's answer or menu
 // key. Questions wait for the owner for the rest of this page (ChatModel.answersRefused,
 // ChatView.swift:63-66).
 answersRefused = false;
 // The guest's host refused its terminal size: herdrup's note line says so instead of an error
 // (GuestPaneView.resizeRefused, GuestPaneView.swift:81, 449, 573).
 resizeRefused = false;
 // The active stream declared that the host owns the terminal grid (e.g. ordinary herdr polled
 // via pane.read). Tied to the stream and cleared whenever a new stream starts.
 hostGrid = false;
 // The host's grid, from the stream's reset and resize frames: what a host-grid or refused guest draws at.
 streamGrid: { cols: number; rows: number } | null = null;
 terminalCanvas: HTMLElement | null = null;
 // The shared agent isn't running (GuestPaneView availability .paused); null while it runs.
 guestPaused: GuestPausedPage | null = null;
 /** Connection dropped and automatic reconnect is running: page stays visible with
  *  RELAY_RECONNECTING, streams stopped and sending disabled until rebuilt on reconnect. */
 reconnecting = false;
 // This page types into the terminal (typesInTerminal): the owner's own, or a terminal-scope web
 // owner's; a guest and a chat-scope owner only watch it.
 terminalTyping = true;
 // The terminal area holds the paused message rather than a stream (replaceTerminal).
 terminalPaused = false;
 shownStatus: [group: string, label: string, since?: number] = ["", ""];
 /** Last observed board activity line for this pane, used to detect turn/activity changes. */
 boardActivityText = "";
 /** Set when a wakeup event arrives while a transcript read is already in flight. */
 private chatWakePending = false;
 /** Set when a wakeup arrives while a topic covers the Inbox, so returning to Inbox refreshes at once. */
 private inboxWakeDirty = false;
 /** Cache epochs captured when this view opened; a sign-out or connection purge invalidates writes. */
 private readonly chatWriteTokens: ChatWriteTokenSnapshot;
 /** Last scheduled poll timer delay (ms), so visibility/focus wakeups know if we're backed off. */
 private refreshTimerDelay = 0;
 /** Timestamp (ms) when the last live transcript read landed. */
 private lastChatLandedAt = 0;
 /** The working dots, the recap and the model line under the chat (chatTail.ts, a topic's too). */
 private readonly tail = new ChatTail();
 /** The last transcript load failed (ChatModel.failure): the working row waits for the next. */
 private chatFailed = false;
 /** True while an initial cold prompt-history Retry is in flight so the keyed control stays
  *  mounted as a focusable busy button instead of swapping to an unkeyed loading paragraph. */
 private chatInitialRetrying = false;
 /** A live read of this chat has landed and been drawn since the last failure: the transcript
  *  on screen is current (a chat remembered from an earlier visit is not, until one lands). */
 private chatLanded = false;
 /** The poll (chatPoll's number) whose live read of this chat landed last, 0 before one lands (a
  *  chat remembered from an earlier visit is not read): prompt history's Open outlines a prompt
  *  only from a read started after it was pressed. */
 private chatLandedPoll = 0;
 private chatResetLanded: { poll: number; after: string } | null = null;
 /** The refusal the chat's current read drops once its page lands (refreshChat): a Refresh's,
  *  carried by any read that supersedes it before it settles (Open's, a restart's); null with
  *  none. */
 private readRefusal: AnswerProblem | null = null;
 /** The drawn turns that could be a prompt history entry's (shownChat): none until a read of
  *  the chat has landed; judged in the context of every loaded entry. */
 shownTurns(entry: PromptLogListEntry): readonly string[] {
  return this.chatLanded && !this.chatFailed ? drawnTurns(this.entries, entry, this.drawnReplies, this.ownerOriginMarked) : [];
 }
 /** The "Chat: …" error the chat's poll last put in the status line: a page that lands later
  *  clears that one, never a line something else wrote since. */
 private chatError = "";
 /** The chat's next live read starts over from its newest page (readLive with no held page),
  *  dropping its history and cursors: Refresh, an older page whose cursor herdr expired, or one
  *  that showed handovers otherwise than the held history (mergeOlder), and a live read that
  *  started over itself (readLive's restart). Cleared only when a newest page lands. Written
  *  only through setPaging, with oldestCursor. */
 private chatRestart = false;
 ctrlArmed = false;
 ctrlButton = button("Ctrl", () => this.setCtrl(!this.ctrlArmed));
 ctrlArmedCue = el("span", "terminal-ctrl-cue", "Ctrl+…");
 chatSurface = el("div", "chat-surface");
 mounted = false;
 // When the terminal last reconnected because herdr ended its stream (frame()).
 streamReconnectAt = 0;
 streamReconnectAttempts = 0;
 // The remembered last screen shown until the first frame (terminalMemory.ts), and whether the
 // stream has drawn a screen worth remembering.
 lastScreen: HTMLElement | null = null;
 terminalShown = false;
 // The terminal opens the first time it is shown, not under Chat (ensureTerminal).
 terminalOpened = false;
 private needsInitialTerminalFocus = false;
 private terminalReplaceSeq = 0;
 topicsButton = Object.assign(button("Topics", () => { void this.toggleSidebar(); }), { className: "mode-topics" });
 chatButton = button("Chat", () => { void this.chooseMode("chat"); });
 terminalButton = button("Terminal", () => { void this.chooseMode("terminal"); });
 terminal: Terminal | null = null;
 webgl: WebglAddon | null = null;
 prediction: TerminalPrediction | null = null;
 guestShareSheet: HTMLDialogElement | null = null;
 guestGramButton: HTMLButtonElement | null = null;
 guestModes: HTMLElement | null = null;
 guestChat = false;
 fit: FitAddon | null = null;
 search: SearchAddon | null = null;
 resize: ResizeObserver | null = null;
 resizeTimer: number | undefined;
 fitTerminal: (() => void) | null = null;
 lastSentTerminalSize: { streamID: string; scopeGeneration: number; cols: number; rows: number } | null = null;
 refreshTimer: number | undefined;
 // Unified per-pane mutation queue: owns serialization, advancement, cancellation, and fail-safe
 // abort of terminal writes (coalesced up to 256 KiB UTF-8 per entry, with bounded pre-ready /
 // reconnect buffering), non-topic ChatPrompt, and Chat-mode inline Press Enter in strict user order.
 private paneMutationQueue: PaneMutationEntry[] = [];
 private terminalStreamEpoch = 0;
 private pendingTerminalBytes = 0;
 private paneMutationInFlight = false;
 private paneDrainScheduled = false;
 private terminalPasteActive = false;
 private terminalState: TerminalStreamState = { kind: "closed" };
 inputFailed = false;
 sequence = new TerminalSequence();
 historyCursor: string | null = null;
 hostHasHistory = false;
 historyRequest = 0;
 historyLoading = false;
 historyArmed = false;
 historyRetryAt = 0;
 historyTimer: number | undefined;
 pendingHistoryScroll: "top" | "up" | null = null;
 historyButton = button("Load earlier output", () => {
  this.historyArmed = true; this.historyRetryAt = 0;
  if (this.terminal && this.terminal.buffer.active.baseY === 0 && !this.pendingHistoryScroll) this.pendingHistoryScroll = "up";
  void this.olderTerminal();
 });
 terminalID = "";
 chat: TranscriptPage | null = null;
 oldestCursor: string | undefined;
 chatEpoch = 0;
 chatPoll = 0;
 /** The poll whose newest-page read is in flight (it started, or started over, from the newest
  *  page), until it settles; null with none. chatRestart says the next read must be the newest
  *  page; this says one is being read now (#582). */
 private newestPoll: number | null = null;
 /** The poll that owns the chat is reading its newest page now (Refresh, or a read that started
  *  over): the chat starts over from that page when it lands. */
 private get newestOwed(): boolean { return this.newestPoll === this.chatPoll; }
 /** The poll whose read is out, until it settles; null with none. Open on a replied prompt waits
  *  for it until a read started since the press lands (PromptSeeker, chatLandedPoll): the chat as
  *  last read draws at once and may lag the prompt log. */
 private chatReading: number | null = null;
 // A guest's last send that has not shown up in the transcript: until when it keeps the poll fast
 // (ChatModel.hasPendingSend and fastPollUntil, chatPoll.ts).
 sendFollow: { until: number } | null = null;
 // Prompts sent from here that the transcript does not show yet, drawn at the tail at once
 // (motion spec §1), and their nodes, kept so each enters once and its receipt cross-fades.
 outgoing: Outgoing[] = [];
 outgoingNodes = new Map<string, HTMLElement>();
 outgoingCount = 0;
 answering = false;
 answerProblem: AnswerProblem | null = null;
 /** Fail-safe focus recovery for an ask submit/dismiss while its triggering control is disabled. */
 askRecovery = new AskRecoveryFocus();
 /** Legacy single-select ask currently resending via Retry, so Retry stays visible in busy state. */
 legacyRetrying: { askID: string; option: string; offersTerminal: boolean } | null = null;
 localAnswers = new Map<string, string[]>();
 /** omp's HTML-form asks: where the owner is in each, and the answers agent.answer_form
  *  reported before the transcript shows them. */
 formStates = new Map<string, AskFormState>();
 localFormAnswers = new Map<string, { answers: AskFormAnswer[]; sent: boolean }>();
 /** Asks agent.dismiss_ask closed, shown Cancelled until the transcript's form_status says so. */
 localDismissed = new Set<string>();
 entries: Entry[] = [];
 // The drawn window's top row (chatWindow.ts); null: the newest rows, until the first draw pins it.
 drawFrom: string | null = null;
 // The first drawn row's index, as of the last draw.
 drawnIndex = 0;
 // The entry ids of the reply rows drawn, as of the last draw (shownTurns).
 drawnReplies: ReadonlySet<string> = new Set();
 // Disclosures the reader opened, kept for rows that leave the window and come back.
 openRows = new Set<string>();
 /** The Inbox's handovers its reader unfolded (chatRelay.ts), by entry id. */
 unfoldedRelays = new Set<string>();
 private stopMcpAppNames: (() => void) | null = null;
 /** The line above the text box and the to-do, reviews, checks and helpers it opens. */
 chatStatus = new ChatStatus(visible => { this.body.classList.toggle("has-status", visible); });
 transcript = el("div", "chat-transcript");
 chatScroll = el("div", "chat-scroll");
 chatFollowing = true;
 chatResize: ResizeObserver | null = null;
 private promptLayoutWidth = 0;
 private promptLayoutDirty = true;
 chatJump = jumpToLatestButton("chat-jump-latest", "Jump to latest message", () => { this.promptSeek.cancel(); this.glideChatToLatest(); });
 // The up arrow stacked above it (turn-origin contract): the owner's previous prompt, loading
 // older pages until one is found; busy while it loads.
 chatJumpMine = jumpToLatestButton("chat-jump-previous-mine", "Jump to my previous message", () => { void this.jumpToPreviousMine(); }, "arrow.up", arrowUpIcon);
 private chatNavSeq = 0;
 private readerScrollSeq = 0;
 private mineBusyNav: number | null = null;
 private lastJumpedMineId: string | null = null;
 private jumpingToRow = false;
 private jumpSettling = false;
 private jumpSettleSeq = 0;
 private cachedMineEntries: readonly Entry[] | null = null;
 private cachedMineOwnerMarked = false;
 private cachedMineIds: string[] = [];
 private cachedMineIdSet: ReadonlySet<string> = new Set();
 private drawnRowsById = new Map<string, HTMLElement>();
 private headerCapsule: HTMLElement | null = null;
 private allAgentsPromptLogButton: HTMLElement | null = null;
 private promptHistoryControlGen = 0;
 private agentPromptHistoryButton: HTMLButtonElement | null = null;
 private agentPromptHistoryDialog: HTMLDialogElement | null = null;
 // requestAnimationFrame id while a tail glide runs (glideChatToLatest); 0 otherwise.
 chatGlide = 0;
 // The terminal's jump button (HerdrApp.swift:5856-5858 owner, GuestPaneView.swift:470-472 guest).
 terminalJump = jumpToLatestButton("terminal-jump-latest", "Jump to latest output", () => this.jumpTerminalToTail());
 subagentSheet: HTMLDialogElement | null = null;
 // The Subagents card's disclosures (ChatView's "subagents-closed" and "subagents-finished").
 subagentsClosed = false;
 subagentsFinishedShown = false;
 // Ticks running subagents' elapsed time each second (ChatSubagentRow's TimelineView).
 subagentTick: number | undefined;
 // The Gitmoot review card's disclosures (ChatView's "reviews-closed" and "reviews-finished").
 reviewsClosed = false;
 reviewsFinishedShown = false;
 // Ticks pending reviews' elapsed time each second (ChatReviewRow's TimelineView).
 reviewTick: number | undefined;
 // The CI checks card's per-surface disclosures ("" for Inbox, topic_id for topics) and active detail sheet.
 ciChecksClosedTopics = new Set<string>();
 ciChecksFinishedShownTopics = new Set<string>();
 ciCheckTick: number | undefined;
 ciCheckLiveCards = new Set<string>();
 private ciCards = new WeakMap<HTMLElement, {
  card: HTMLElement;
  opens: boolean;
  topic: string;
  lastSig: string;
  summary: string;
  entries: Map<string, { check: TranscriptCiCheck; isChecking: boolean }>;
  mainHeading: { btn: HTMLButtonElement; chevron: HTMLElement; label: HTMLElement; open: boolean | null; chevronGen: number };
  finishedHeading: { btn: HTMLButtonElement; chevron: HTMLElement; label: HTMLElement; open: boolean | null; chevronGen: number } | null;
  rows: Map<string, { el: HTMLElement; dot: HTMLElement; title: HTMLElement; sub: HTMLElement; outcome: HTMLElement }>;
  draw: () => void;
 }>();
 private coldCiBudget = new ColdCiPollBudget();
 private coldCiDeadlineTimer: number | undefined;
 ciSheet: { dialog: HTMLDialogElement; checkId: string; topic: string; hasLiveJob: boolean; update: (checks: readonly TranscriptCiCheck[], checkingIds: ReadonlySet<string>) => void } | null = null;
 questionSheet: HTMLDialogElement | null = null;
 noteSheet: HTMLDialogElement | null = null;
 selectionSheet: HTMLDialogElement | null = null;
 messageMenu: { id: string; text: string; markdown: boolean; selection: string | null } | null = null;
 refreshQuestion: (() => void) | null = null;
 /** The top of the chat (ChatView topSentinel): empty while idle, "Loading earlier messages" while
  *  the older page loads, a Retry after it failed. Reaching it loads earlier rows (checkTop). */
 earlier = el("div", "chat-earlier");
 olderLoad: OlderLoad = "idle";
 hibernation: HibernationState = { phase: "awake" };
 sleepingTranscriptDegraded = false;
 sleepingNote = el("div", "sleeping-banner");
 sleepingNoteDot = el("span", "sleeping-banner-dot");
 sleepingNoteText = el("span", "sleeping-banner-text");
 sleepingWakeBtn = button("Wake", () => { void this.wakeSleepingAgent(); });
 /** Counts each time the chat starts its held history over (a new session, a newest page that
  *  shares nothing with it): an older page asked for before belongs to the history it replaced. */
 private historyEpoch = 0;
 input = el("textarea", "chat-input");
 editor: ComposerEditor | null = null;
 composerResize: ResizeObserver | null = null;
 stopFileDrop: (() => void) | null = null;
 stopClipboardPaste: (() => void) | null = null;
 /** The composer card (openChat): in the page's body, or in the open topic's chat (placeComposer). */
 private composerCard: HTMLElement | null = null;
 private listenPlayer: ChatListenPlayer | null = null;
 private offListenSettings: (() => void) | null = null;
 /** The open topic the composer writes to while Topics shows it (TopicsHost.composer): the same
  *  composer, its send going to the topic. Null: the Inbox, or the terminal. */
 private topicComposer: TopicComposer | null = null;
 send = button("Send", () => { void this.sendPrompt(); });
 prompts = new SavedPromptsMenu(text => {
  if (this.disposed || this.sending || this.dictation.busy) return;
  this.input.value = text; this.input.dispatchEvent(new Event("input")); void this.sendPrompt();
 }, error => { this.composerNote(errorText(error)); }, () => this.topicsButton);
 sending = false;
 attachments: GramAttachment[] = [];
 private attachmentsByDraft = new Map<string, GramAttachment[]>();
 private seenAttachmentPaths = new Set<string>();
 private modeSwitch: HTMLElement | null = null;
 private modeThumb = el("span", "mode-thumb");
 private modeResize: ResizeObserver | null = null;
 attachmentStrip = el("div", "gstrip pane-attachments");
 picking = false;
 attach = button("", () => { void this.pickFiles(); });
 dictation = new ComposerDictation(this.input, () => {
  const busy = this.dictation?.busy ?? false, blocked = this.composerBlocked;
  this.send.disabled = blocked || this.sending || busy; this.prompts.button.disabled = blocked || this.sending || busy;
  // Dictation reports its busy state; the field's disabled state is this page's to render, from
  // the page's pause, the topic's (closed) and dictation's together (fieldDisabled, #533).
  this.input.disabled = this.fieldDisabled();
  this.relayout();
 }, () => { this.setCtrl(false); this.editor?.collapse(); }, () => { void this.sendPrompt(); }, () => this.view?.name ?? "");
 /** The field takes no typing while the page is paused, dictation writes it, or it writes to a
  *  closed topic. */
 private fieldDisabled(): boolean { return !!this.guestPaused || (this.dictation?.busy ?? false) || !!this.sendsToTopic()?.closed(); }
 /** The pane's draft and unsent text (composerDraft.ts); the composer stays editable while a write
  *  is out (as Swift's replyBar), and the write's outcome settles there. */
 draft: PaneDraft;
 /** The draft's key: the pane (its AgentTarget), with the topic the composer writes to. */
 private draftKey: string;
 /** The send whose click is queued behind earlier terminal input, not yet dispatched: closing
  *  the composer cancels it, its text coming back (sendPrompt, rule 2). */
 queuedSend: DraftSend | null = null;
 readonly draftView: ComposerView = {
  showField: (text) => { this.input.value = text; this.relayout(); },
  unsentChanged: () => this.drawUnsent(),
  olderChanged: () => this.drawOlder(),
 };
 /** The composer's layout (openChat's), for a field or line that changed without typing. */
 relayout: () => void = () => {};
 // Under the composer, muted lines: the unsent text and Restore (composerDraft.ts restore); in
 // the browser, an older page's draft, read-only, with Copy and Dismiss (never sent).
 composerLines = el("div", "composer-lines");
 unsentRow = el("div", "composer-unsent");
 unsentText = el("span", "composer-unsent-text");
 unsentRestore = el("button", "composer-line-action", "Restore");
 olderRow = el("div", "composer-older");
 olderText = el("span", "composer-older-text");
 olderCopy = el("button", "composer-line-action", "Copy");
 olderDismiss = el("button", "composer-line-action", "Dismiss");
 constructor(readonly target: AgentTarget, initialDraft?: string, readonly plainTerminal = false, private readonly initialFocus = true) {
  this.chatWriteTokens = beginChatWriteAll(target);
  this.status.setAttribute("role", "status");
  this.draftKey = JSON.stringify(target);
  this.draft = composerDrafts.pane(this.draftKey);
  this.input.rows = 1; this.input.placeholder = plainTerminal ? "Write text without running it" : "Type a reply…"; this.input.autocapitalize = "off"; this.input.spellcheck = false;
  this.input.setAttribute("aria-label", plainTerminal ? "Text for the terminal" : "Reply to the agent");
  this.unsentRestore.type = "button";
  this.unsentRestore.onclick = () => this.stored(this.draft.restore());
  this.unsentRow.append(this.unsentText, this.unsentRestore);
  this.olderCopy.type = "button"; this.olderDismiss.type = "button";
  this.olderRow.append(this.olderText, this.olderCopy, this.olderDismiss);
  this.composerLines.append(this.unsentRow, this.olderRow);
  // Opening reads the pane's texts as stored now (another tab may have changed them).
  this.draft.attach(this.draftView);
  this.stopMcpAppNames = mcpAppNames.subscribe(() => {
   if (this.disposed || this.promptReader().guest) return;
   if (this.entries.some(isMcpGuestEntry)) this.drawChat(false);
  });
  this.input.value = this.draft.draft();
  this.drawUnsent();
  this.drawOlder();
  this.input.addEventListener("beforeinput", event => {
   if (!this.ctrlArmed || !event.data || event.isComposing) return;
   const code = this.controlByte(event.data);
   if (code === null) return;
   event.preventDefault(); this.setCtrl(false);
   this.noteTerminalTyping();
   this.queueTerminalInput(code);
  });
  // Every change to the field is an edit, typed or the page's (a saved prompt, dictation).
  this.input.addEventListener("input", () => this.saveDraft());
  if (initialDraft !== undefined) { this.input.value = initialDraft; this.saveDraft(); }
  this.input.addEventListener("keydown", e => { if (composerEnterSends(e)) { e.preventDefault(); void this.sendPrompt(); } });
 }
 /** An edit: the field's text is the pane's draft. */
 saveDraft() {
  this.stored(this.draft.saveDraft(this.input.value));
 }
 /** stored: false when storage refused the pane's texts, which this page still holds. */
 stored(stored: boolean) {
  if (!stored && !this.disposed) this.composerNote("Draft is kept in this window only: local storage is unavailable.");
 }
 /** The topic the composer writes to now: the open topic while Topics shows it. */
 private sendsToTopic(): TopicComposer | null { return this.topicOpen ? this.topicComposer : null; }
 /** The conversation the composer's files belong to: the open topic's id, "" for the Inbox. Every
  *  attachment call names it: calls run at once and in no order, so none may rely on an earlier one. */
 private composerScope(): string { return this.sendsToTopic()?.topicID ?? ""; }
 /** What the composer has to say (a send's, a file's, the draft's): under the open topic it
  *  writes to, else on the page's note line. */
 private composerNote(text: string, hold: StatusHold = "") { this.noteTo(this.sendsToTopic(), text, hold); }
 /** A note for one destination: under that topic (shown again when it is), else the page's line. */
 private noteTo(topic: TopicComposer | null, text: string, hold: StatusHold = "") {
  if (topic) topic.note(text); else this.setStatus(text, hold);
 }
 /** Whether the inline Press Enter action can send CR straight to the pane's terminal. */
 private canPressEnter(): boolean {
  return this.terminalTyping && !this.inputFailed && !this.guestPaused && !this.reconnecting;
 }
 /** Disarms inline Press Enter recovery synchronously when the held transcript cursor expires
  *  so CR is never dispatched before a replacement newest-page reload confirms the session. */
 private invalidateRecoveryBaseline() {
  this.recoveryBaselineExpired = true;
  for (const rec of this.paneSends.values()) rec.recoveryInvalidated = true;
  if (this.statusSend) this.statusSend.recoveryInvalidated = true;
  if (this.latestPaneSend) this.latestPaneSend.recoveryInvalidated = true;
  this.renderStatus();
 }
 /** Whether any outbox-tracked pane send still depends on the current transcript session baseline. */
 private hasPendingRecovery(): boolean {
  return this.paneSends.size > 0 || this.statusSend?.tracking === "outbox";
 }
 /** Whether a newer newest-page reset (`live.reset`) already supersedes `poll`'s expired `held`
  *  cursor without risking a stale session baseline. Poll start order does not establish server
  *  processing order, so a same-session Refresh only supersedes `held` when it moved to a
  *  different cursor and no outbox pane send relies on the current session baseline. */
 private cursorExpirySuperseded(poll: number, held: TranscriptPage | null): boolean {
  const reset = this.chatResetLanded;
  if (!held || !reset || reset.poll <= poll) return false;
  if (this.chat && this.chat.session_id !== held.session_id) return true;
  if (reset.after === held.after || this.chat?.after === held.after) return false;
  return !this.hasPendingRecovery();
 }
 /** Shared transcript-validity check for a pane send whose Press Enter action has not been
  *  invalidated by matching, rollover/detach, recovery baseline expiry, or outbox eviction. */
 private isEnterRecordStillPending(send: PaneSendRecord): boolean {
  return send.tracking === "outbox" && !send.recoveryInvalidated && this.outgoing.some(o => o.id === send.id);
 }
 /** Whether `send` is still the active, outbox-tracked, unmatched pane send that owns Press Enter. */
 private isActiveEnterTarget(send: PaneSendRecord): boolean {
  if (!this.isEnterRecordStillPending(send) || send.enterState !== "none") return false;
  if (this.statusSend !== send) return false;
  return this.latestPaneSend === null || this.latestPaneSend === send;
 }
 /** Whether an already-accepted/queued Press Enter is still valid to dispatch when its FIFO turn
  *  arrives. Unlike `isActiveEnterTarget`, a later prompt replacing `latestPaneSend` or clearing
  *  `statusSend` preserves the earlier queued Enter in strict FIFO order; only actual transcript
  *  invalidation (match, rollover/detach, or recovery baseline expiry) cancels it. */
 private canDispatchQueuedEnter(send: PaneSendRecord): boolean {
  return this.isEnterRecordStillPending(send) && send.enterState === "queued";
 }
 /** Writes an explicit non-send footer status caption (Notice=N3), clearing any active send
  *  receipt without disturbing transient `connectionStatus` or `chatError`. */
 setStatus(text: string, hold: StatusHold = "") {
  this.statusText = text;
  this.statusHold = hold;
  this.statusSend = null;
  this.renderStatus();
 }
 /** Whether the footer text stays through a send's outcome. Chat sends, and presses Enter, without
  *  the terminal's stream: there a "stream" text gives way, unless failed input blocks sending. */
 private get statusStays(): boolean {
  return this.statusHold === "send" || this.statusHold === "stream" && (this.mode === "terminal" || this.inputFailed);
 }
 /** Takes a held text away; the receipt that waited under it shows. */
 private endHold() {
  this.statusText = "";
  this.statusHold = "";
  this.renderStatus();
 }
 /** Shows `send`'s receipt: now, or under a held text until that ends. */
 private showReceipt(send: PaneSendRecord) {
  if (!this.statusStays) { this.statusText = ""; this.statusHold = ""; }
  this.statusSend = send;
  this.renderStatus();
 }
 /** Updates transient relay/connection status (`RELAY_RECONNECTING`) without disturbing
  *  explicit errors, transcript read errors, or active pane send receipts (`statusSend`). */
 setConnectionStatus(text: string) {
  if (this.connectionStatus === text) return;
  this.connectionStatus = text;
  this.renderStatus();
 }
 /** Updates the subtle neutral terminal status (reconnecting, local warning, or async input error). */
 private setTerminalStatus(text: string, kind: TerminalStatusKind = "", clearAfterMs = 0) {
  clearTimeout(this.terminalStatusTimer);
  this.terminalStatusTimer = undefined;
  const nextKind: TerminalStatusKind = text ? kind : "";
  const seq = text ? ++this.terminalStatusSeq : this.terminalStatusSeq;
  this.terminalStatusKind = nextKind;
  if (this.terminalStatus !== text) {
   this.terminalStatus = text;
   this.renderStatus();
  }
  if (text && clearAfterMs > 0) {
   this.terminalStatusTimer = window.setTimeout(() => {
    this.terminalStatusTimer = undefined;
    if (this.terminalStatusSeq === seq && this.terminalStatus === text && this.terminalStatusKind === nextKind && !this.disposed) {
     this.terminalStatus = "";
     this.terminalStatusKind = "";
     this.renderStatus();
    }
   }, clearAfterMs);
  }
 }
 /** Purely computes and reconciles the footer status DOM from independent layers:
  *  1. Explicit general status (`statusText`)
  *  2. Subtle neutral terminal status (`terminalStatus`, while in Terminal mode)
  *  3. Transient relay/connection backoff (`connectionStatus`)
  *  4. Transient transcript read error (`chatError`, while in Chat mode)
  *  5. Active pane send delivery receipt (`statusSend`, derived from tracking/receipt/enterState)
  *  Reuses the mounted Press Enter button and label when the same send still owns the action so
  *  polls never swallow clicks or drop keyboard focus. */
 private renderStatus() {
  let text = "";
  let enterSend: PaneSendRecord | null = null;
  if (this.statusText) {
   text = this.statusText;
  } else if (this.terminalStatus && this.terminalVisible) {
   text = this.terminalStatus;
  } else if (this.connectionStatus) {
   text = this.connectionStatus;
  } else if (this.chatError && this.mode === "chat") {
   text = this.chatError;
  } else if (this.statusSend && this.statusSend.tracking !== "matched") {
   const send = this.statusSend;
   if (send.receipt === "needsEnter") {
    if (send.tracking === "outbox") {
     if (send.enterState === "sending" || (send.enterState === "queued" && this.canPressEnter())) {
      text = "Sending Enter…";
     } else if (send.enterState === "sent") {
      text = "";
     } else if (this.isActiveEnterTarget(send) && this.canPressEnter() && this.mode === "chat" && !this.plainTerminal) {
      text = send.note || "Waiting for Enter in terminal";
      enterSend = send;
     } else {
      text = "Waiting for Enter in terminal — check Terminal";
     }
    } else {
     text = send.enterState === "sending"
      ? "Sending Enter — check Terminal"
      : send.enterState === "sent"
       ? "Enter sent to terminal — check Terminal"
       : "Waiting for Enter in terminal — check Terminal";
    }
   } else if (send.receipt === "submitted") {
    text = send.note || (send.tracking === "detached" && this.mode === "chat" && !this.plainTerminal ? outgoingReceipt("submitted") : "");
   } else {
    text = send.note;
   }
  }
  if (enterSend) {
   if (this.statusEnterMount?.send === enterSend) {
    if (this.statusEnterMount.label.textContent !== text) {
     this.statusEnterMount.label.textContent = text;
     this.relayout();
    }
    return;
   }
   const label = el("span", "interaction-status-text", text);
   const press = button("Press Enter", () => { void this.pressTerminalEnter(enterSend, press); });
   press.className = "interaction-status-action";
   this.statusEnterMount = { send: enterSend, label, button: press };
   this.statusRenderedText = null;
   this.status.replaceChildren(label, press);
   this.relayout();
   return;
  }
  if (this.statusEnterMount === null && this.statusRenderedText === text) return;
  this.statusEnterMount = null;
  this.statusRenderedText = text;
  if (text) this.status.replaceChildren(text);
  else this.status.replaceChildren();
  this.relayout();
 }
 /** Failure transition for inline Press Enter writes. If no stream replacement occurred since
  *  dispatch (`streamEpoch === this.terminalStreamEpoch`), marks `this.inputFailed = true` and
  *  surfaces the reconnect error. If a replacement stream opened meanwhile, leaves the new stream
  *  healthy and withdraws the Press Enter button with Terminal guidance. */
 private handleTerminalInputFailure(generation: number, streamEpoch: number, error: unknown, send?: PaneSendRecord) {
  if (this.disposed || generation !== this.generation) return;
  if (streamEpoch === this.terminalStreamEpoch) {
   this.inputFailed = true;
   if (send) send.receipt = "unconfirmed";
   this.setStatus(errorText(error) + " Reconnect before typing again.", "stream");
   return;
  }
  if (send && this.statusSend === send) {
   send.receipt = "unconfirmed";
   send.note = "Couldn't confirm Enter — check Terminal before sending again.";
   this.renderStatus();
  }
 }
 /** Sends Enter (\r) directly to the pane's terminal from ChatView when a prompt is waiting
  *  unsubmitted in the PTY input buffer, serialized on the unified per-pane mutation queue with
  *  ChatPrompt and terminal writes so they never overlap at the same input line. Uses the
  *  explicit Desk.terminalPressEnter RPC with the ready stream ID (or "" when no stream is ready)
  *  so web cancels a held Enter immediately on StopTerminal/Refresh while desktop Go still fences
  *  on acknowledged pipelined paste delivery. Strictly one-shot once dispatched; if canceled or
  *  aborted before dispatch, re-enables the button cleanly (#880). The queue owns advancement
  *  immediately once Desk.terminalPressEnter settles; receipt/chat refresh work runs strictly
  *  outside the queued write callback. */
 private async pressTerminalEnter(send: PaneSendRecord, trigger?: HTMLButtonElement) {
  if (this.disposed || !this.canPressEnter() || !this.isActiveEnterTarget(send)) return;
  if (trigger) trigger.disabled = true;
  send.enterState = "queued";
  const generation = this.generation;
  let dispatched = false;
  try {
   const outcome = await this.enqueuePaneWrite(async () => {
    if (!this.canPressEnter() || !this.canDispatchQueuedEnter(send)) return { sent: false as const };
    dispatched = true;
    send.enterState = "sending";
    if (this.statusSend === send) this.renderStatus();
    const streamEpoch = this.terminalStreamEpoch;
    const streamID = this.isTerminalReady() ? this.terminalID : "";
    try {
     await Desk.terminalPressEnter(this.token, streamID);
     return { sent: true as const };
    } catch (e) {
     this.handleTerminalInputFailure(generation, streamEpoch, e, send);
     this.prunePaneMutationQueue({
      mode: "retireEpoch",
      maxStreamEpoch: streamEpoch,
      reason: this.inputFailed ? INPUT_FAILED_RECONNECT_NOTE : TERMINAL_WRITE_FAILED_NOTE,
     });
     return { sent: false as const };
    }
   });
   if (outcome.status === "aborted") {
    if (outcome.reason !== null && !this.disposed && generation === this.generation && this.statusSend === send) {
     send.note = outcome.reason;
    }
    return;
   }
   if (!outcome.value.sent || this.disposed || generation !== this.generation) return;
   send.enterState = "sent";
   this.sendFollow = { until: Date.now() + CHAT_SEND_FOLLOW_MS };
   if (this.statusSend === send) {
    if (send.tracking === "outbox") this.statusSend = null;
    this.renderStatus();
   }
   if (this.mode === "chat") void this.refreshChat(generation);
  } finally {
   if (!dispatched && send.enterState === "queued") {
    send.enterState = "none";
    if (!this.disposed && this.statusSend === send) {
     if (trigger && this.statusEnterMount?.button === trigger && this.isActiveEnterTarget(send)) {
      trigger.disabled = false;
     }
     this.renderStatus();
    }
   }
  }
 }
 /** The field's prompt: the topic's (Message <title>, or Closed) where it writes to one. */
 private composerPlaceholder(): string {
  return this.sendsToTopic()?.placeholder() ?? (this.plainTerminal ? "Write text without running it" : "Type a reply…");
 }
 private draftKeyFor(topicID: string): string {
  return JSON.stringify(topicID ? { ...this.target, topic: topicID } : this.target);
 }
 /** Updates staged attachments for one composer scope (topic or Inbox), drawing them only if that
  *  scope is the one on screen. */
 applyAttachments(files: GramAttachment[], note: string, scope?: string) {
  const key = scope === undefined ? this.draftKey : this.draftKeyFor(scope);
  if (files.length) this.attachmentsByDraft.set(key, files); else this.attachmentsByDraft.delete(key);
  if (key !== this.draftKey) return;
  this.attachments = files; this.renderAttachments();
  if (note) this.composerNote(note);
 }
 /** Puts the one composer where it writes now: under the open topic's conversation while Topics
  *  shows one, else in the page's body (the Inbox's, the terminal's). Each place keeps its own
  *  draft and staged attachments (the pane's, or the pane's and topic's). */
 private placeComposer() {
  const card = this.composerCard;
  if (!card) return;
  const parent = this.sendsToTopic()?.slot ?? this.body;
  if (card.parentElement !== parent) parent.append(card, this.composerLines);
  const key = this.draftKeyFor(this.composerScope());
  if (key !== this.draftKey) {
   // Dictation writes the draft it started in: it stops before the field shows another (#533).
   this.dictation.stop();
   this.stored(this.draft.flush()); this.draft.detach(this.draftView);
   if (this.attachments.length) this.attachmentsByDraft.set(this.draftKey, this.attachments);
   else this.attachmentsByDraft.delete(this.draftKey);
   this.draftKey = key; this.draft = composerDrafts.pane(key);
   this.draft.attach(this.draftView);
   this.input.value = this.draft.draft();
   this.attachments = this.attachmentsByDraft.get(key) ?? [];
   this.renderAttachments();
   this.drawUnsent(); this.drawOlder();
  }
  this.input.disabled = this.fieldDisabled();
  this.input.placeholder = this.guestPaused?.placeholder ?? this.composerPlaceholder();
  this.relayout();
 }
 /** The unsent line as the pane's draft has it; the composer's layout makes room for it. */
 drawUnsent() {
  const unsent = this.draft.unsent();
  this.unsentRow.hidden = unsent === null;
  this.unsentText.textContent = unsent === null ? "" : unsentLine(unsent);
  this.unsentText.title = unsent?.text ?? "";
  this.drawLines();
 }
 /** The older page's draft (browser), as stored now: one line, read-only. Copy puts all of it on
  *  the clipboard; Dismiss removes it while it is still the text shown (a newer one is drawn
  *  instead). It never reaches the field or a send. */
 drawOlder() {
  const older = this.draft.older();
  this.olderRow.hidden = older === null;
  this.olderText.textContent = older === null ? "" : `Older draft: ${older.replace(/\s+/g, " ").trim()}`;
  this.olderText.title = older ?? "";
  this.olderCopy.textContent = "Copy";
  this.olderCopy.onclick = older === null ? null : () => {
   navigator.clipboard.writeText(older).then(
    () => { if (!this.disposed) this.olderCopy.textContent = "Copied"; },
    () => { if (!this.disposed) this.setStatus("Couldn't copy the older draft."); });
  };
  this.olderDismiss.onclick = older === null ? null : () => {
   if (this.draft.dismissOlder(older) === "refused") { this.setStatus("Couldn't dismiss the older draft: local storage is unavailable."); return; }
   this.drawOlder();
  };
  this.drawLines();
 }
 /** The lines under the composer show when either has something; the layout makes room. */
 drawLines() {
  this.composerLines.hidden = this.unsentRow.hidden && this.olderRow.hidden;
  this.relayout();
 }
 setCtrl(armed: boolean) {
  this.ctrlArmed = armed; this.ctrlButton.setAttribute("aria-pressed", String(armed));
  setPillVisible(this.ctrlArmedCue, armed);
 }
 controlByte(text: string): string | null {
  if (text.length !== 1) return null;
  const code = text.toUpperCase().charCodeAt(0);
  return text === " " ? "\0" : text === "?" ? "\x7f" : code >= 64 && code <= 95 ? String.fromCharCode(code & 31) : null;
 }
 private isTerminalReady(): boolean {
  return this.terminalState.kind === "ready";
 }
 private canBufferTerminalInput(): boolean {
  return this.terminalState.kind === "opening" || this.terminalState.kind === "reconnectScheduled";
 }
 private setTerminalState(next: TerminalStreamState) {
  if (this.terminalState.kind === "reconnectScheduled") {
   clearTimeout(this.terminalState.timer);
  }
  this.terminalState = next;
 }
 private enqueuePaneWrite<T>(
  write: () => Promise<T>,
  cancelSignal?: Promise<unknown>,
 ): Promise<PaneMutationOutcome<T>> {
  const { promise, resolve, reject } = Promise.withResolvers<PaneMutationOutcome<T>>();
  const entry: Extract<PaneMutationEntry, { kind: "write" }> = {
   kind: "write",
   generation: this.generation,
   streamEpoch: this.terminalStreamEpoch,
   write: write as () => Promise<unknown>,
   resolve: resolve as (outcome: PaneMutationOutcome<unknown>) => void,
   reject,
  };
  this.paneMutationQueue.push(entry);
  if (cancelSignal) {
   void cancelSignal.then(() => {
    const idx = this.paneMutationQueue.indexOf(entry);
    if (idx === -1) return;
    this.paneMutationQueue.splice(idx, 1);
    entry.resolve({ status: "aborted", reason: null });
    if (!this.disposed) this.schedulePaneDrain();
   });
  }
  this.schedulePaneDrain();
  return promise;
 }
 private canDrainPaneHead(): boolean {
  const head = this.paneMutationQueue[0];
  if (!head) return false;
  if (head.kind !== "terminal") return true;
  return this.isTerminalReady() || !this.terminalTyping || !!this.guestPaused;
 }
 private schedulePaneDrain() {
  if (this.paneMutationInFlight || this.paneDrainScheduled || this.disposed) return;
  if (!this.canDrainPaneHead()) return;
  this.paneDrainScheduled = true;
  void Promise.resolve().then(() => {
   this.paneDrainScheduled = false;
   void this.drainPaneMutations();
  });
 }
 /** Single pruning pass over the pane mutation queue with explicit modes for policy,
  *  prediction ack-failure settlement, and byte accounting:
  *  - `"teardown"`: drops all entries silently (`reason: null`) without settling predictions
  *    (caller is disposing the surface/predictor).
  *  - `"retireEpoch"`: drops entries at or before `maxStreamEpoch` plus anything queued behind
  *    a discarded queued terminal write, settling predictions and preserving fresh input queued
  *    for a replacement stream.
  *  - `"dropBuffered"`: drops all queued terminal input and any write queued behind a dropped
  *    terminal write, settling predictions while leaving independent earlier writes intact. */
 private prunePaneMutationQueue(prune: PaneQueuePrune) {
  const pending = this.paneMutationQueue;
  const kept: PaneMutationEntry[] = [];
  let droppedTerminal = false;
  let keptTerminalBytes = 0;
  const settlePredictions = prune.mode !== "teardown";
  const reason = prune.mode === "teardown" ? null : prune.reason;
  for (const entry of pending) {
   let drop: boolean;
   switch (prune.mode) {
    case "teardown":
     drop = true;
     break;
    case "retireEpoch":
     drop = entry.streamEpoch <= prune.maxStreamEpoch || droppedTerminal;
     break;
    case "dropBuffered":
     drop = entry.kind === "terminal" || droppedTerminal;
     break;
   }
   if (drop) {
    if (entry.kind === "terminal") {
     droppedTerminal = true;
     if (settlePredictions && this.prediction) {
      for (const batch of entry.batches) this.prediction.acked(batch, true);
     }
    } else {
     entry.resolve({ status: "aborted", reason });
    }
    continue;
   }
   if (entry.kind === "terminal") keptTerminalBytes += entry.bytes;
   kept.push(entry);
  }
  this.paneMutationQueue = kept;
  this.pendingTerminalBytes = keptTerminalBytes;
  if (kept.length > 0 && !this.disposed) this.schedulePaneDrain();
 }
 /** Drops queued/buffered terminal input and aborts any write queued behind a dropped terminal
  *  write, while leaving writes with no dropped terminal write ahead of them untouched. */
 private clearPendingTerminalInput() {
  this.prunePaneMutationQueue({ mode: "dropBuffered", reason: TERMINAL_WRITE_DROPPED_NOTE });
 }
 private enqueuePendingTerminalInput(text: string, textBytes: number, hasPaste: boolean, batch?: number) {
  const last = this.paneMutationQueue.at(-1);
  if (last && last.kind === "terminal" && last.streamEpoch === this.terminalStreamEpoch && last.bytes + textBytes <= MAX_TERMINAL_INPUT_BYTES) {
   last.text += text;
   last.bytes += textBytes;
   last.hasPaste ||= hasPaste;
   if (batch !== undefined) last.batches.push(batch);
  } else {
   this.paneMutationQueue.push({
    kind: "terminal",
    text,
    bytes: textBytes,
    batches: batch !== undefined ? [batch] : [],
    hasPaste,
    streamEpoch: this.terminalStreamEpoch,
   });
  }
  this.pendingTerminalBytes += textBytes;
 }
 private appendPreReadyInput(text: string) {
  const eventBytes = utf8Encoder.encode(text).length;
  if (this.pendingTerminalBytes + eventBytes > MAX_PENDING_TERMINAL_INPUT_BYTES) {
   this.setTerminalStatus("Paste too large while reconnecting — try again once connected", "pasteRefused", TERMINAL_INPUT_WARNING_MS);
   return;
  }
  // Pre-ready buffered input (even a small earlier paste) is never eligible to dismiss a
  // paste-refused warning raised before the replacement stream finished connecting (#996).
  this.enqueuePendingTerminalInput(text, eventBytes, false);
 }
 queueTerminalInput(text: string, isPaste = false) {
  if (this.disposed || this.reconnecting || !this.terminalTyping || this.guestPaused || !text) return;
  if (!this.isTerminalReady()) {
   if (!this.canBufferTerminalInput()) return;
   this.appendPreReadyInput(text);
   return;
  }
  const textBytes = utf8Encoder.encode(text).length;
  const batch = this.prediction?.userBytes(text);
  this.enqueuePendingTerminalInput(text, textBytes, isPaste, batch);
  this.schedulePaneDrain();
 }
 private async drainPaneMutations() {
  if (this.paneMutationInFlight || this.disposed) return;
  this.paneMutationInFlight = true;
  try {
   while (!this.disposed && this.paneMutationQueue.length > 0) {
    const head = this.paneMutationQueue[0]!;
    if (head.kind === "terminal") {
     if (this.reconnecting || !this.terminalTyping || this.guestPaused) {
      this.clearPendingTerminalInput();
      continue;
     }
     if (!this.isTerminalReady()) return;
     this.paneMutationQueue.shift();
     this.pendingTerminalBytes = Math.max(0, this.pendingTerminalBytes - head.bytes);
     const generation = this.generation;
     const streamID = this.terminalID;
     const streamEpoch = this.terminalStreamEpoch;
     const prediction = this.prediction;
     const statusSeqBeforeWrite = this.terminalStatusSeq;
     const chunk = head.text;
     const batches = head.batches;
     for (const batch of batches) prediction?.sent(batch);
     try {
      await Desk.terminalInput(this.token, streamID, chunk);
      if (this.disposed || generation !== this.generation) return;
      for (const batch of batches) prediction?.acked(batch);
      if (
       (this.terminalStatusKind === "warning" || (this.terminalStatusKind === "pasteRefused" && head.hasPaste)) &&
       this.terminalStatusSeq === statusSeqBeforeWrite &&
       streamID === this.terminalID
      ) {
       this.setTerminalStatus("");
      }
     } catch (e) {
      for (const batch of batches) prediction?.acked(batch, true);
      const replaced = streamID !== this.terminalID;
      // Whole-class fail-safe: abort every queued mutation at or before this write's originating
      // stream epoch (and anything queued behind a discarded queued terminal write), while
      // preserving fresh typing accepted for a replacement stream opened after Refresh.
      this.prunePaneMutationQueue({
       mode: "retireEpoch",
       maxStreamEpoch: streamEpoch,
       reason: replaced ? TERMINAL_WRITE_DROPPED_NOTE : TERMINAL_WRITE_FAILED_NOTE,
      });
      if (this.disposed || generation !== this.generation) return;
      if (replaced) {
       this.setTerminalStatus(TERMINAL_WRITE_DROPPED_NOTE, "warning", TERMINAL_INPUT_WARNING_MS);
       return;
      }
      this.prediction?.reset();
      const msg = errorText(e);
      this.setTerminalStatus("Input failed — check terminal before retyping: " + msg, "warning", TERMINAL_INPUT_WARNING_MS);
      if (/not connected|surface changed/i.test(msg) && this.terminalState.kind === "ready" && this.terminalState.streamID === streamID) {
       this.setTerminalState({ kind: "disconnected" });
       void this.reconnectTerminal();
       return;
      }
      return;
     }
     continue;
    }
    this.paneMutationQueue.shift();
    if (head.generation !== this.generation) {
     head.resolve({ status: "aborted", reason: null });
     continue;
    }
    try {
     const value = await head.write();
     head.resolve({ status: "completed", value });
    } catch (e) {
     head.reject(e);
    }
   }
  } finally {
   this.paneMutationInFlight = false;
   if (!this.disposed && this.canDrainPaneHead()) {
    this.schedulePaneDrain();
   }
  }
 }
 mountKeys() {
  if (this.view?.guest) { this.mountMenuKeys(); return; }
  const scroll = el("div", "terminal-key-scroll");
  const cap = (label: string, sequence: string, glyph?: string) => {
   const key = button(glyph ? "" : label, () => { this.setCtrl(false); if (!this.sending) { this.noteTerminalTyping(); this.queueTerminalInput(sequence); } });
   key.setAttribute("aria-label", label);
   if (glyph) key.append(composerGlyph(glyph, 14));
   key.onpointerdown = event => event.preventDefault();
   return key;
  };
  const group = (...keys: HTMLElement[]) => { const row = el("div", "terminal-key-group"); row.append(...keys); return row; };
  const space = cap("space", " "); space.className = "terminal-space-key";
  // The same jump as the overlay button: both bump jumpToTailToken (HerdrApp.swift:6417).
  const top = button("", () => this.jumpTerminalToTop());
  top.setAttribute("aria-label", "Jump to top"); top.append(composerGlyph("key-top", 14));
  top.onpointerdown = event => event.preventDefault();
  const latest = button("", () => this.jumpTerminalToTail());
  latest.setAttribute("aria-label", "Jump to latest output"); latest.append(composerGlyph("key-latest", 14));
  latest.onpointerdown = event => event.preventDefault();
  this.ctrlButton.onpointerdown = event => event.preventDefault(); this.setCtrl(false);
  scroll.append(cap("esc", "\x1b"), space,
   group(cap("Left", "\x1b[D", "key-left"), cap("Up", "\x1b[A", "key-up"), cap("Down", "\x1b[B", "key-down"), cap("Right", "\x1b[C", "key-right")),
   group(cap("end", "\x1b[F"), top, latest),
   group(cap("tab", "\t"), cap("S-Tab", "\x1b[Z")),
   group(this.ctrlButton, cap("^P", "\x10"), cap("^C", "\x03")));
  const enter = cap("Enter", "\r", "key-enter"); enter.className = "terminal-enter-key";
  this.ctrlArmedCue.hidden = true;
  this.ctrlArmedCue.setAttribute("aria-hidden", "true");
  this.keyRow.append(this.ctrlArmedCue, scroll, enter); this.body.append(this.keyRow);
 }
 /** GuestMenuKeyBar (GuestPaneView.swift:1043-1097) in the quick-key row's place: the owner's
  *  esc, space, arrows, tab and pinned Return, only keys a guest's host accepts and nothing that
  *  types text. A guest pane has no other quick keys; the bar shows while the agent waits. */
 mountMenuKeys() {
  const cap = (label: string, key: string, glyph?: string) => {
   const cap = button(glyph ? "" : label, () => this.sendMenuKey(key));
   cap.setAttribute("aria-label", key);
   if (glyph) cap.append(composerGlyph(glyph, 14));
   cap.onpointerdown = event => event.preventDefault();
   return cap;
  };
  const scroll = el("div", "terminal-key-scroll");
  const space = cap("space", "Space"); space.className = "terminal-space-key";
  const arrows = el("div", "terminal-key-group");
  arrows.append(cap("Left", "Left", "key-left"), cap("Up", "Up", "key-up"), cap("Down", "Down", "key-down"), cap("Right", "Right", "key-right"));
  scroll.append(cap("esc", "Escape"), space, arrows, cap("tab", "Tab"));
  const enter = cap("Enter", "Enter", "key-enter"); enter.className = "terminal-enter-key";
  this.keyRow.classList.add("guest-menu-keys");
  this.keyRow.append(scroll, enter); this.body.append(this.guestBanner, this.keyRow);
  this.updateGuestQuestion();
 }
 /** Presses one of the owner's menu keys in the shared pane (GuestPaneView.sendMenuKey,
  *  GuestPaneView.swift:834-852). A refused key while the agent is still blocked means a host
  *  that keeps answers for the owner (Go reads the agent again): the keys go and the page
  *  waits for the owner. */
 sendMenuKey(key: string) {
  const generation = this.generation;
  this.menuKeyQueue = this.menuKeyQueue.then(async () => {
   if (this.disposed || generation !== this.generation || this.answersRefused) return;
   try {
    const reply = await Desk.guestMenuKey(this.token, key);
    if (this.disposed || generation !== this.generation) return;
    if (!this.statusStays) this.setStatus("");
    if (reply.ownerAnswers) this.refuseAnswers();
   } catch (error) { if (!this.disposed) this.setStatus(errorText(error)); }
  });
 }
 refuseAnswers() {
  if (this.answersRefused) return;
  this.answersRefused = true;
  this.updateStatus(...this.shownStatus);
  if (this.chat) this.drawChat(false);
 }
 /** The guest's question banner and menu keys for the agent's board group; null for the owner. */
 updateGuestQuestion(): GuestQuestion | null {
  const view = this.view;
  if (!view?.guest) return null;
  // Paused: NOT RUNNING, with no note line and no menu keys (GuestPaneView.swift:406-409, 571).
  const question: GuestQuestion = this.guestPaused ? { banner: null, tone: "faint", menuKeys: false, label: this.guestPaused.pill }
   : guestQuestion(view.name, view.guestOwner ?? "", this.shownStatus[0], this.answersRefused, this.mode === "terminal", this.resizeRefused, this.terminalTyping);
  this.guestBanner.textContent = question.banner ?? "";
  this.guestBanner.hidden = !question.banner;
  this.guestBanner.dataset.keys = String(question.menuKeys);
  this.guestBanner.dataset.tone = question.tone;
  this.keyRow.hidden = !question.menuKeys;
  return question;
 }
 async open() {
  this.attach.setAttribute("aria-label", "Attach file");
  const [attachIcon, backIcon, refreshIcon, findIcon, prevIcon, nextIcon] = await Promise.all([
   symbol("paperclip", 18, "regular"),
   symbol("chevron.left", 16, "semibold"),
   symbol("arrow.clockwise", 15, "medium"),
   symbol("magnifyingglass", 15, "semibold"),
   symbol("chevron.up", 12, "semibold"),
   symbol("chevron.down", 12, "semibold"),
  ]);
  if (this.disposed) return;
  this.attach.append(attachIcon);
  const bar = this.toolbar = el("header", "interaction-toolbar");
  // The pane header's controls are icon buttons (buttons.css), each named and with its tooltip.
  const iconButton = (label: string, action: () => void, cls = "") => {
   const b = button("", action);
   b.className = `icon-button ${cls}`.trim(); b.setAttribute("aria-label", label); tooltip(b, label);
   return b;
  };
  const back = iconButton("Back", () => { closeInteraction(true); document.getElementById("select")!.hidden = false; }, "pane-back icon-button-round glass glass-control glass-pill");
  back.setAttribute("data-glass-lens", "");
  back.append(backIcon);
  const capsule = this.headerCapsule = el("div", "pane-header-capsule glass glass-control glass-pill");
  capsule.setAttribute("data-glass-lens", "");
  const refresh = iconButton("Refresh", () => this.refresh());
  refresh.append(refreshIcon);
  // InlineSearchToggle (InlineSearchField.swift): 15 pt semibold, a toggle (toggleFind sets
  // aria-pressed).
  const find = iconButton("Search", () => this.toggleFind());
  find.setAttribute("aria-pressed", "false");
  find.append(findIcon);
  this.findToggle = find;
  // The ••• menu (HerdrApp.swift 6227-6281, PaneHeaderControls.swift 80-119) is Go's native
  // menu (Desk.paneMenu); the item chosen comes back as events.paneActionChosen.
  const more = iconButton(this.plainTerminal ? "Terminal actions" : "Agent actions", () => this.showPaneMenu());
  more.setAttribute("aria-haspopup", "menu"); more.setAttribute("aria-expanded", "false");
  this.more = more; void this.showMuted(false);
  // Prompt history clock is inserted before ••• once view & owner scope are known (syncPromptHistoryControl).
  capsule.append(find, refresh, more);
  this.findBar.setAttribute("data-glass-lens", "");
  this.findInput.type = "search"; this.findInput.placeholder = "Find";
  this.findInput.oninput = () => this.updateFind(true);
  this.findInput.onkeydown = event => {
   if (event.key === "Escape") { event.preventDefault(); this.toggleFind(false); }
   if (event.key === "Enter") { event.preventDefault(); this.updateFind(false, event.shiftKey ? -1 : 1); }
  };
  const previous = iconButton("Previous match", () => this.updateFind(false, -1)); previous.append(prevIcon);
  const next = iconButton("Next match", () => this.updateFind(false, 1)); next.append(nextIcon);
  this.findBar.append(this.findInput, this.findCount, previous, next); this.findBar.hidden = true;
  this.titleBlock.append(this.title, this.stateLine);
  const modes = this.modeSwitch = el("div", "chat-terminal-switch glass glass-pill");
  modes.setAttribute("data-glass-lens", "");
  this.modeThumb.setAttribute("aria-hidden", "true");
  modes.append(this.modeThumb, this.topicsButton, this.chatButton, this.terminalButton);
  modes.hidden = true; this.topicsButton.hidden = true;
  bar.append(back, this.titleBlock, this.findBar, modes, capsule);
  if (this.disposed) return;
  // The floating header sits above the body; the note sits above the key row and composer.
  clearRoot();
  root.prepend(bar, this.body, ...(this.topics ? [this.topics.sidebar] : []));
  this.observeToolbar(bar, modes);
  this.body.append(this.status);
  try {
   const view = await (this.plainTerminal ? Desk.openTerminalView(this.target, this.token) : Desk.openAgentView(this.target, this.token));
   if (this.disposed || this.reconnecting) { await Desk.closeAgentView(this.token); return; }
   this.view = view; this.title.textContent = view.heading;
   // A guest's page starts watching only; a terminal-scope web owner's learns it may type from
   // the connection below, before the terminal opens.
   this.terminalTyping = !view.guest;
   this.boardActivityText = boardActivity(lastBoard, this.target);
   this.hibernation = initialHibernationState(view.hibernated, view.hibernatedSinceUnixMs, view.wakeError);
   this.renderSleepingBanner();
   this.setupRequired = view.setupRequired ?? "";
   this.updateStatus(view.group, view.status, view.statusSinceUnixMs);
   const muteKey = this.target.machineID.startsWith("guest:") ? this.target.machineID : view.paneID;
   void Desk.paneMuted(muteKey).then(muted => this.showMuted(muted), () => undefined);
   // A failed check (null) is no answer: Refresh asks again (#584).
   const chat = chatHarness(view.harness) && view.guest ? await Desk.guestChatAvailable(this.token).catch(() => null) : undefined;
   if (this.disposed || this.reconnecting) return;
   this.syncAttachButton();
   if (view.guest) {
    const connection = (await Desk.state().catch(() => null))?.guest;
    this.guestPaused = guestPausedPage(connection?.availability, view.name);
    this.terminalTyping = typesInTerminal(view, connection);
    this.ownerScope = connection?.ownerScope;
    if (this.disposed || this.reconnecting) return;
    this.guestModes = modes;
    // The guest's one Gram with this shared agent selected (#697); the grant is Access.ID().
    const share = (await Desk.state().catch(() => null))?.guest?.access;
    const grant = share ? grantKey(share) : null;
    const gram = button("Gram", () => window.dispatchEvent(new CustomEvent("guest-gram", { detail: grant })));
    gram.className = "mode-gram"; // chatTools.css makes room for four modes on a phone
    gram.hidden = !view.guestGram; this.guestGramButton = gram;
   }
   await this.acceptChat(view, chat, modes);
   if (view.guest) this.showGuestPaused();
  } catch (e) { if (!this.disposed && !this.reconnecting) this.setStatus(errorText(e)); }
 }
 /** A web owner's grant scope as last admitted (GuestConnection.ownerScope). */
 ownerScope: string | undefined;
 /** Advances with each change of ownerScope: a resize answer from an earlier one is stale. */
 scopeGeneration = 0;
 /** Whether this view has owner detail scope (desktop owner OR approved browser owner link). */
 private hasOwnerDetails(): boolean {
  return opensOwnerDetails(!!this.view?.guest, this.ownerScope);
 }
 /** Whether the server advertised `capabilities.guest_tools` for this guest view. */
 private guestTools = false;
 private canShowInlinePage(): boolean {
  if (this.disposed || this.plainTerminal || !this.view || !this.toolsToggle) return false;
  if ((this.view.guest || webGuest) && !this.guestTools) return false;
  if (isMyGo() && !this.view.guest && this.view.paneID.includes("/")) return false;
  return true;
 }
 private readonly inlinePages: InlinePageController = createInlinePageController({
  canShow: () => this.canShowInlinePage(),
  openViewer: file => {
   setActiveChatFileToken(this.token);
   return openInlinePageViewer(file, {
    viewToken: this.token,
    resolveFile: path => this.tools?.findChatFile(path),
    maxInlineHeight: () => Math.max(120, Math.round((this.chatScroll.clientHeight || window.innerHeight || 600) * 0.6)),
    onHeightChange: () => { this.keepChatPlace(); this.followChat(); this.noteChatPlace(); },
   });
  },
  onChange: () => { this.keepChatPlace(); this.followChat(); this.noteChatPlace(); },
 });
 /** Whether this view opens per-agent details (prompt history, subagent / review / CI sheets):
  *  owners always, and guests when the server advertises `guest_tools`. */
 private opensAgentDetails(): boolean {
  return opensAgentDetails(!!this.view?.guest, this.ownerScope, this.guestTools);
 }
 /** Shows the composer paperclip for owners, for guests with `guest_tools`, or on older servers
  *  when `share_gram` is enabled. Plain terminals never attach files. */
 syncAttachButton() {
  this.attach.hidden = this.plainTerminal || (!!this.view?.guest && !this.view.guestGram && !this.guestTools);
 }
 /** A renewal admitted the owner under another scope: what the earlier grant refused (the
  *  terminal size, resizeRefused) is asked again under this one, at once. */
 applyOwnerScope(scope: string | undefined) {
  if (scope === this.ownerScope) return;
  const wasOwner = this.hasOwnerDetails();
  this.ownerScope = scope;
  this.scopeGeneration++;
  void this.syncPromptHistoryControl();
  if (wasOwner !== this.hasOwnerDetails()) {
   if (!this.hasOwnerDetails()) {
    this.coldCiBudget.reset();
    this.clearColdCiDeadlineTimer();
   }
   if (this.chat && this.mode === "chat") this.drawChat(false);
   this.topics?.refreshLiveness();
  }
  this.lastSentTerminalSize = null;
  this.syncToolTerminalCapabilities();
  if (!this.resizeRefused) return;
  this.resizeRefused = false;
  if (!this.hostGrid) resetHostGridViewport(this.terminalCanvas, this.terminal, textSize("terminal"));
  this.updateGuestQuestion();
  this.fitTerminal?.();
 }
 /** A web owner's scope as last admitted: a terminal-scope grant types into the terminal shown
  *  now, a chat-scope one (again) only watches it; a guest never types (typesInTerminal). */
 applyTerminalTyping(typing: boolean) {
  if (typing === this.terminalTyping) return;
  this.terminalTyping = typing;
  if (!typing) this.clearPendingTerminalInput();
  if (this.terminal) this.terminal.options.disableStdin = !typing;
  this.syncToolTerminalCapabilities();
  this.updateGuestQuestion();
  this.renderStatus();
  this.relayout();
 }
 /** The share paused or resumed (GuestPaneView.setAvailability, GuestPaneView.swift:757-762). */
 applyGuestAvailability(availability: string | undefined) {
  const view = this.view;
  if (!view?.guest) return;
  const next = guestPausedPage(availability, view.name);
  if (!next === !this.guestPaused) return;
  this.guestPaused = next;
  this.showGuestPaused();
  this.renderStatus();
  if (!this.mounted) return;
  // The terminal is unmounted while paused and remounted fresh on resume (:441-445, streamGen).
  void this.reconnectTerminal();
  // The chat reads no more while paused (live: false, :133) and polls again on resume.
  if (next) {
   clearTimeout(this.refreshTimer); this.refreshTimer = undefined; this.refreshTimerDelay = 0; this.clearColdCiDeadlineTimer();
   this.clearChatRecoveryTimer();
  } else if (this.mode === "chat") {
   void this.refreshChat(this.generation);
  } else if (this.chatRecoveryNeeded) {
   this.wakeChatRecovery();
  }
 }
 /** Nothing can be sent or attached: the share is paused, or the connection dropped. */
 private get composerBlocked() { return !!this.guestPaused || this.reconnecting; }
 /** Pill, note line and composer for the share's availability: paused, the composer is off and
  *  says "Agent unavailable" (canCompose, placeholder: GuestPaneView.swift:515, 587-596). */
 showGuestPaused() {
  const paused = !!this.guestPaused, blocked = this.composerBlocked;
  // The mic is also the running dictation's stop button: disabling it would leave capture on
  // with no way to end it (#113 review). Stop first; its words stay in the field, and its
  // render must not re-enable the input after the lines below.
  if (paused) this.dictation.stop();
  this.renderSleepingBanner();
  this.updateStatus(...this.shownStatus);
  this.input.disabled = this.fieldDisabled();
  this.input.placeholder = this.guestPaused?.placeholder ?? this.composerPlaceholder();
  this.send.disabled = blocked || this.sending || this.dictation.busy;
  this.attach.disabled = blocked || this.sending || this.picking;
  this.prompts.button.disabled = blocked || this.sending || this.dictation.busy;
  this.dictation.button.disabled = paused || this.sending;
  // The working row goes with the poll (ChatView live).
  if (this.chat && this.mode === "chat") this.drawChat(false);
  this.topics?.refreshLiveness();
  this.relayout();
 }
 changeTextSize(surface: TextSurface, delta: number | "reset") {
  try { changeTextSize(surface, delta); }
  catch (error) { this.setStatus(errorText(error)); }
 }
 private hasReachableToolPrompts(): boolean {
  return !!this.toolsToggle && !this.toolsToggle.hidden;
 }
 private hasReachableToolTerminalsCreate(): boolean {
  return !!this.toolsToggle && !this.toolsToggle.hidden && this.toolTerminalCapabilities().canCreate;
 }
 showPaneMenu() {
  const view = this.view;
  if (!view || this.disposed) return;
  const canPromptHistory = this.hasOwnerDetails() && !this.plainTerminal && this.chatAvailable && !this.hasReachableToolPrompts();
  const terminalScope = lastBoard ? { machineID: lastBoard.machineID, session: lastBoard.session } : { machineID: this.target.machineID, session: this.target.session };
  const canNewTerminal = this.hasOwnerDetails() && this.terminalTyping
   && deskOffers("openCreation", "createTerminal")
   && terminalsSupported(terminalScope)
   && !this.hasReachableToolTerminalsCreate();
  void Desk.paneMenu({
   paneID: view.paneID, plain: this.plainTerminal,
   hasSelection: this.terminalVisible && !!this.terminal?.hasSelection(),
   canShare: !this.plainTerminal && !view.shareUnsupported && sharesAgent(view.guest, this.ownerScope),
   ...(canPromptHistory ? { canPromptHistory: true } : {}),
   ...(canNewTerminal ? { canNewTerminal: true } : {}),
   ...(!this.plainTerminal && this.mode === "chat" ? { inChat: true, showDetails: chatShowDetails(), foldAgentMessages: foldAgentMessages() } : {}),
  }).catch(error => { if (!this.disposed) this.setStatus(errorText(error)); });
 }
 /** Carries out the ••• item Go reports (HerdrApp.swift 6227-6281); the sheet an item opens is
  *  opened with its event (in the browser, with the selection the menu made). */
 choosePaneAction(request: PaneAction) {
  const action = request.action;
  const view = this.view;
  if (!view) return;
  switch (action) {
   case "copy-screen": case "copy-recent":
    // PaneHeaderControls.swift 80-101: agent.read (visible / recent) onto the pasteboard.
    void Desk.readAgentText(this.token, action === "copy-recent").then(text => { if (!this.disposed) return Desk.gramCopyText(text); }).catch(error => { if (!this.disposed) this.setStatus(errorText(error)); });
    break;
   case "copy-selection": void Desk.gramCopyText(this.terminal?.getSelection() ?? ""); break;
   // Section "Text size" (PaneHeaderControls.swift 105-119).
   case "text-increase": this.changeTextSize(this.textSurface(), 1); break;
   case "text-decrease": this.changeTextSize(this.textSurface(), -1); break;
   case "text-reset": this.changeTextSize(this.textSurface(), "reset"); break;
   case "toggle-details": changeChatShowDetails(!chatShowDetails()); break;
   case "toggle-agent-messages": changeFoldAgentMessages(!foldAgentMessages()); break;
   case "prompt-history":
    if (this.chatAvailable && this.opensAgentDetails() && this.more) this.openAgentPromptHistory(this.more);
    break;
   case "new-terminal":
    if (this.hasOwnerDetails() && this.terminalTyping && deskOffers("openCreation", "createTerminal")) {
     const scope = lastBoard ? { machineID: lastBoard.machineID, session: lastBoard.session } : { machineID: this.target.machineID, session: this.target.session };
     void showNewTerminal(scope, async () => { await refreshTerminals(scope, { force: true }); });
    }
    break;
   case "share":
    if (!sharesAgent(view.guest, this.ownerScope)) return;
    this.guestShareSheet?.close();
    this.guestShareSheet = openGuestShare(this.token, view.name);
    break;
   // AgentAvatarMenuButton → AgentAvatarSheet (AgentAvatarViews.swift 277-283; HerdrApp.swift 6252-6254).
   case "avatar": openAvatarSheet(request, view.heading); break;
   // Go has flipped the stored mute; the label follows (HerdrApp.swift 6255-6261).
   case "mute": case "unmute": void this.showMuted(action === "mute"); break;
   // Close agent: Go closed the pane; back to the agents list (HerdrApp.swift 6262-6269).
   case "close": closeInteraction(true); document.getElementById("select")!.hidden = false; break;
  }
 }
 /** PaneActionsMenuLabel (PaneHeaderControls.swift 66-77): an ellipsis, or a struck bell while
  *  this pane's notifications are muted, 15 pt medium. */
 async showMuted(muted: boolean) {
  const more = this.more;
  if (!more) return;
  more.classList.toggle("muted", muted);
  if (!muted) {
   more.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><g fill="currentColor"><circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/></g></svg>';
   return;
  }
  if (appleSymbols()) {
   const glyph = await symbol("bell.slash", 15, "medium");
   if (more.classList.contains("muted")) more.replaceChildren(glyph);
   return;
  }
  const glyph = el("span", "pane-muted-glyph");
  glyph.style.setProperty("--muted-icon", `url("${bellSlashIcon}")`);
  more.replaceChildren(glyph);
 }
 resizeText() {
  this.prediction?.reset();
  if (this.terminal) this.terminal.options.fontSize = textSize("terminal");
  this.toolTerminals?.applyFontSize(textSize("terminal"));
  this.fitTerminal?.();
  this.promptLayoutDirty = true;
  this.relayout();
  this.followChat();
 }
 refreshShowDetails() {
  if (this.disposed) return;
  if (this.chat && this.mode === "chat") this.drawChat(false);
  this.topics?.refreshLiveness();
 }
 syncHibernation(hibernated: boolean, sinceUnixMs?: number, wakeError?: string): boolean {
  const prev = this.hibernation;
  const next = reduceHibernation(prev, { type: "sync", hibernated, sinceUnixMs, wakeError });
  const changed = prev.phase !== next.phase || prev.sinceUnixMs !== next.sinceUnixMs || prev.error !== next.error;
  this.hibernation = next;
  if (!changed) return false;
  this.renderSleepingBanner();
  if (next.phase === "awake" && prev.phase !== "awake" && this.sleepingTranscriptDegraded) {
   this.sleepingTranscriptDegraded = false;
   if (this.mode === "chat") void this.refreshChat(this.generation);
  }
  return true;
 }
 private setHibernation(next: HibernationState) {
  this.hibernation = next;
  this.renderSleepingBanner();
  this.updateStatus(...this.shownStatus);
 }
 private renderSleepingBanner() {
  const banner = this.guestPaused ? null : sleepingBanner(this.hibernation, new Date());
  if (!banner) {
   this.sleepingNote.hidden = true;
   this.sleepingNote.replaceChildren();
   return;
  }
  this.sleepingNote.hidden = false;
  this.sleepingNote.dataset.testid = "sleeping-banner";
  this.sleepingNote.dataset.phase = this.hibernation.phase;
  this.sleepingNoteDot.setAttribute("aria-hidden", "true");
  this.sleepingNoteDot.className = banner.busy ? "activity-spinner" : "sleeping-banner-dot";
  this.sleepingNoteText.textContent = banner.text;
  if (banner.actionLabel) {
   this.sleepingWakeBtn.className = "sleeping-wake-btn button-secondary";
   this.sleepingWakeBtn.dataset.testid = "sleeping-wake-button";
   this.sleepingWakeBtn.textContent = banner.actionLabel;
   this.sleepingWakeBtn.disabled = false;
   this.sleepingNote.replaceChildren(this.sleepingNoteDot, this.sleepingNoteText, this.sleepingWakeBtn);
  } else {
   this.sleepingNote.replaceChildren(this.sleepingNoteDot, this.sleepingNoteText);
  }
 }
 async wakeSleepingAgent() {
  if (this.disposed || !this.view || this.hibernation.phase === "awake" || this.hibernation.phase === "waking") return;
  this.setHibernation(reduceHibernation(this.hibernation, { type: "wake_start" }));
  const isWaking = () => !this.disposed && this.hibernation.phase === "waking";
  while (isWaking()) {
   try {
    await Desk.wakeAgent(this.token);
    if (!this.disposed) this.wakeChatPoll();
    return;
   } catch (e) {
    const error = errorText(e);
    // herdr waits 30 s per request, while a wake's tries can take minutes: asking again waits on.
    if (isPaneWakingError(error)) continue;
    if (!this.disposed) this.setHibernation(reduceHibernation(this.hibernation, { type: "wake_failed", error }));
    return;
   }
  }
 }
 updateStatus(group: string, label: string, since?: number) {
  clearInterval(this.statusTimer);
  const wasLive = this.chatLive();
  this.shownStatus = [group, label, since];
  const sleepingLabel = !this.guestPaused ? sleepingStatusLabel(this.hibernation, new Date()) : null;
  if (this.guestPaused || sleepingLabel !== null) since = undefined;
  // NEEDS <OWNER> while the question waits for the owner (GuestPaneView.statusPill, GuestPaneView.swift:411-413).
  const shown = this.updateGuestQuestion()?.label ?? sleepingLabel ?? label;
  this.stateLine.dataset.group = this.guestPaused ? "paused"
   : sleepingLabel !== null ? (this.hibernation.phase === "waking" ? "waking" : "sleeping")
   : group;
  // A status dot for every state (one size app-wide, owner 2026-11-30), the activity indicator
  // while working (owner picks 2026-11-24, item 6). Keep an existing dot attached so CSS
  // background-color transitions smoothly between states.
  const nextMarkCls = this.stateLine.dataset.group === "working" || this.stateLine.dataset.group === "waking" ? "activity-spinner" : "pane-state-dot";
  const prevMark = this.stateLine.firstElementChild as HTMLElement | null;
  const prevLabel = this.stateLine.querySelector<HTMLElement>(".pane-state-label");
  if (prevMark?.className === nextMarkCls && prevLabel) {
   if (prevLabel.textContent !== shown) {
    prevLabel.textContent = shown;
    if (motionMode() !== "still") prevLabel.animate?.([{ opacity: 0.4 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
   }
  } else {
   const mark = el("span", nextMarkCls);
   mark.setAttribute("aria-hidden", "true");
   this.stateLine.replaceChildren(mark, el("span", "pane-state-label", shown), this.stateAge);
   if (prevMark && motionMode() !== "still") mark.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
  }
  const updateAge = () => {
   if (since === undefined) { this.stateAge.textContent = ""; return; }
   const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
   const minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
   this.stateAge.textContent = hours > 0 ? `${hours}h ${minutes % 60}m`
    : minutes >= 10 ? `${minutes}m` : minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
  };
  updateAge();
  if (since !== undefined) this.statusTimer = window.setInterval(updateAge, 1000);
  // The working row and the recap follow the board status (ChatView's agentStatus) between
  // polls, failed ones included: each redraws when whether it shows no longer matches the page.
  if (this.chat && this.mode === "chat" && (wasLive !== this.chatLive() || (this.agentWorking() && !this.workingHidden) !== this.tail.shows().working || !!this.renderRecap() !== this.tail.shows().recap)) this.drawChat(false);
 }
 /** User-triggered Find toggle (Search button, ⌘F, Escape, topic covering): supersedes any
  *  in-flight chat navigation when Find opens or closes (herdrup #637, review F2). */
 toggleFind(open = !this.findOpen) {
  if (open && this.topicOpen) return;
  if (open !== this.findOpen) this.beginChatNav();
  this.setFindOpen(open);
 }
 /** Updates Find bar visibility and highlight state without advancing `chatNavSeq`. */
 private setFindOpen(open: boolean) {
  if (open && this.topicOpen) return;
  if (open !== this.findOpen) {
   this.findGeneration++;
   this.lastJumpedMineId = null;
   if (open) this.promptSeek.cancel();
  }
  this.findOpen = open;
  this.findBar.hidden = !open; this.titleBlock.hidden = open;
  if (this.toolbar) this.toolbar.dataset.findOpen = String(open);
  this.findToggle?.setAttribute("aria-pressed", String(open));
  this.findToggle?.setAttribute("aria-label", open ? "Close search" : "Search");
  if (open) { this.findInput.focus(); if (this.chat && this.mode === "chat") this.drawChat(false); this.updateFind(true); }
  else { this.findInput.value = ""; this.pinWindowToView(); this.updateFind(true); if (this.mode === "terminal") this.focusTerminal(); this.positionModeThumb(true); }
  this.syncToolbarInset();
  this.updateChatJump();
 }
 /** Closes Find as part of a navigation command that already claimed `beginChatNav()`. */
 private closeFind() {
  if (this.findOpen) this.setFindOpen(false);
 }
 /** `reveal`: bring the current match into view. Only the owner's own Find actions do; a redraw
  *  re-marks the matches where the reader left them (owner 2026-11-10: each poll snapped the
  *  chat back to a match while scrolling). */
 updateFind(reset = false, step = 0, reveal = true) {
  const query = this.findInput.value;
  if (this.mode === "terminal") {
   if (!query) { this.search?.clearDecorations(); this.findCount.textContent = ""; return; }
   const styles = getComputedStyle(document.documentElement);
   const options = { decorations: { matchBackground: styles.getPropertyValue("--color-surface-raised").trim(), activeMatchBackground: styles.getPropertyValue("--color-text-dim").trim(), matchOverviewRuler: styles.getPropertyValue("--color-text-dim").trim(), activeMatchColorOverviewRuler: styles.getPropertyValue("--color-text").trim() } };
   if (step < 0) this.search?.findPrevious(query, options); else this.search?.findNext(query, options);
   return;
  }
  if (reset) { this.findIndex = 0; this.markFind(query); }
  let marks = this.selectFind(query, this.findIndex + step);
  if (!marks || !this.findOpen || !reveal) return;
  let match = openToMatch(marks, this.transcript);
  // The opened message was drawn anew, from more of its text: its matches are marked again, once.
  if (!match.isConnected) {
   this.markFind(query);
   marks = this.selectFind(query, this.findIndex);
   if (!marks) return;
   match = openToMatch(marks, this.transcript);
  }
  this.scrollChat(() => match.scrollIntoView({ block: "center" }));
 }
 /** Marks every match of `query` in the chat anew. */
 private markFind(query: string) {
  for (const mark of this.transcript.querySelectorAll("mark.pane-find-hit")) { const parent = mark.parentNode!; mark.replaceWith(document.createTextNode(mark.textContent ?? "")); parent.normalize(); }
  this.findMatches = [];
  if (query) {
   const pattern = findPattern(query);
   for (const row of this.transcript.children) this.findMatches.push(...markMatches(row, pattern));
  }
  syncAttachmentStripFind(this.transcript);
  this.promptLayoutDirty = true;
  this.fitPromptBubbles();
 }
 /** Makes the match at `index`, counted round, the current one and returns its marks. */
 private selectFind(query: string, index: number) {
  const count = this.findMatches.length;
  if (count) this.findIndex = (index + count) % count;
  this.findMatches.forEach((marks, at) => marks.forEach(mark => mark.classList.toggle("current", at === this.findIndex)));
  this.findCount.textContent = query ? count ? `${this.findIndex + 1} of ${count}` : "No matches" : "";
  return this.findMatches[this.findIndex];
 }
 private async syncPromptHistoryControl() {
  const capsule = this.headerCapsule, more = this.more;
  if (!capsule || !more || this.plainTerminal || !this.view) return;
  const gen = ++this.promptHistoryControlGen;
  if (this.hasOwnerDetails()) {
   this.agentPromptHistoryButton?.remove();
   this.agentPromptHistoryButton = null;
   if (!promptLogOffered()) {
    if (this.allAgentsPromptLogButton) {
     removePromptLogButton(this.allAgentsPromptLogButton);
     this.allAgentsPromptLogButton.remove();
     this.allAgentsPromptLogButton = null;
    }
    return;
   }
   if (!this.allAgentsPromptLogButton) {
    const btn = await promptLogButton();
    if (this.disposed || gen !== this.promptHistoryControlGen || !this.hasOwnerDetails()) {
     removePromptLogButton(btn);
     return;
    }
    this.allAgentsPromptLogButton = btn;
    capsule.insertBefore(btn, more);
   }
   return;
  }
  // Guests never see the all-agents history: they keep the per-agent clock when guest_tools is advertised.
  if (this.allAgentsPromptLogButton) {
   removePromptLogButton(this.allAgentsPromptLogButton);
   this.allAgentsPromptLogButton.remove();
   this.allAgentsPromptLogButton = null;
  }
  if (!this.agentPromptHistoryButton) {
   const btn = await createPromptHistoryClockButton({
    className: "agent-prompt-history-button",
    hidden: true,
    ariaLabel: "Prompt history",
    onOpen: (anchor, keyboard) => this.openAgentPromptHistory(anchor, keyboard),
   });
   if (this.disposed || gen !== this.promptHistoryControlGen || this.hasOwnerDetails()) return;
   this.agentPromptHistoryButton = btn;
   capsule.insertBefore(btn, more);
  }
  const show = this.chatAvailable && this.opensAgentDetails();
  this.agentPromptHistoryButton.hidden = !show;
  if (!show) {
   this.agentPromptHistoryDialog?.close();
   this.agentPromptHistoryDialog = null;
  }
 }
 /** Opens this agent's own prompt history popover/sheet (newest-first user prompts in this
  *  conversation), separate from the Agents list's cross-agent prompt history. On a cold open
  *  (e.g. Terminal-first with no cached transcript) or when a newest-page cursor recovery is owed,
  *  kicks off a newest-page transcript read so the popover shows live loading/retry states. */
 private openAgentPromptHistory(anchor: HTMLElement, keyboard = false) {
  this.agentPromptHistoryDialog?.close();
  if (this.disposed || !this.chatAvailable || !this.opensAgentDetails()) return;
  if ((this.chat === null || this.chatRestart) && this.chatReading === null) {
   this.chatFailed = false;
   this.chatInitialRetrying = false;
   void this.refreshChat(this.generation);
  }
  this.agentPromptHistoryDialog = openPromptHistoryDialog({
   anchor,
   keyboard,
   extraClass: "agent-prompt-history",
   paint: dialogEl => this.paintAgentPromptHistory(dialogEl),
   onClose: dialogEl => {
    if (this.agentPromptHistoryDialog === dialogEl) this.agentPromptHistoryDialog = null;
   },
  });
 }
 /** Repaints the open per-agent prompt history popover in place, keeping scroll and focus. */
 private paintAgentPromptHistory(d: HTMLDialogElement | null = this.agentPromptHistoryDialog) {
  if (!d) return;
  const agentName = this.view?.name?.trim();
  const items = buildAgentPromptHistory(this.entries);
  const now = Date.now();
  const nodes: HTMLElement[] = [];
  const makeBusyAction = (label: string, focusKey: string, loading: boolean, state: string, onActivate: () => void) => {
   const control = setPromptHistoryFocusKey(button(label, () => {
    if (loading) return;
    onActivate();
   }), focusKey);
   control.className = "prompt-log-older";
   if (loading) {
    control.setAttribute("aria-disabled", "true");
    control.setAttribute("aria-busy", "true");
   }
   control.dataset.state = state;
   return control;
  };
  if (items.length) {
   const section = el("section", "prompt-log-section");
   const head = el("div", "prompt-log-section-head");
   head.append(el("span", "prompt-log-section-title", "This agent"), el("span", "prompt-log-section-count", String(items.length)));
   section.append(head);
   for (const item of items) {
    const row = el("div", "prompt-log-row");
    const openBtn = setPromptHistoryFocusKey(button("", () => {
     d.close();
     void this.jumpToPromptFromHistory(item.id);
    }), `prompt:${item.id}`);
    openBtn.className = "prompt-log-open";
    openBtn.dataset.promptId = item.id;
    const lines = el("div", "prompt-log-lines");
    const first = el("div", "prompt-log-line");
    first.append(el("span", "prompt-log-prompt", item.text));
    const age = agentPromptAge(item, now);
    if (age) first.append(el("span", "prompt-log-age", age));
    lines.append(first);
    const sub = agentPromptSubtitle(item);
    if (sub) lines.append(el("div", "prompt-log-subtitle", sub));
    openBtn.append(lines);
    row.append(openBtn);
    section.append(row);
   }
   nodes.push(section);
  } else if (this.chat === null) {
   if (this.chatFailed || this.chatInitialRetrying) {
    const loading = this.chatReading !== null;
    nodes.push(makeBusyAction(
     loading ? "Loading prompts…" : "Couldn't load prompts · Retry",
     "retry-initial",
     loading,
     loading ? "loading" : "failed",
     () => {
      if (this.chatReading !== null) return;
      this.chatFailed = false;
      this.chatInitialRetrying = true;
      void this.refreshChat(this.generation);
      this.paintAgentPromptHistory();
     },
    ));
   } else {
    nodes.push(el("p", "prompt-log-empty", "Loading prompts…"));
   }
  } else {
   nodes.push(el("p", "prompt-log-empty", "No prompts in this conversation"));
  }
  if (this.chat !== null && this.chatRestart) {
   const loading = this.chatReading !== null;
   nodes.push(makeBusyAction(
    loading ? "Loading earlier prompts…" : "Couldn't refresh earlier prompts · Retry",
    "older",
    loading,
    loading ? "loading" : "failed",
    () => {
     if (this.chatReading !== null) return;
     this.chatFailed = false;
     void this.refreshChat(this.generation);
     this.paintAgentPromptHistory();
    },
   ));
  } else if (this.paging) {
   const loading = this.olderLoad === "loading";
   const failed = this.olderLoad === "failed";
   const label = loading
    ? "Loading earlier prompts…"
    : failed
     ? "Couldn't load earlier prompts · Retry"
     : "Load earlier prompts";
   nodes.push(makeBusyAction(label, "older", loading, this.olderLoad, () => {
    if (this.olderLoad === "loading") return;
    if (this.olderLoad === "failed") this.olderLoad = "idle";
    void this.loadEarlier(this.generation);
   }));
  }
  renderPromptHistoryFrame(d, {
   title: agentName ? `Prompt history · ${agentName}` : "Prompt history",
   nodes,
  });
 }
 /** Advances the shared monotonic chat navigation token, superseding any in-flight Up search. */
 private beginChatNav(): number {
  const next = ++this.chatNavSeq;
  if (this.mineBusyNav !== null) {
   this.mineBusyNav = null;
   if (!this.disposed) this.updateChatJump();
  }
  return next;
 }
 /** Marks a manual reader scroll so an in-flight Up search yields without cancelling scroll-to-top paging. */
 private noteReaderScroll() {
  this.readerScrollSeq++;
  if (this.mineBusyNav !== null) {
   this.mineBusyNav = null;
   if (!this.disposed) this.updateChatJump();
  }
 }
 private get mineBusy(): boolean {
  return this.mineBusyNav !== null && this.mineBusyNav === this.chatNavSeq;
 }
 /** Jumps straight to a prompt clicked inside this agent's prompt history popover. */
 private async jumpToPromptFromHistory(id: string) {
  if (this.disposed || !this.chatAvailable) return;
  const nav = this.beginChatNav();
  this.promptSeek.cancel();
  this.stopChatGlide();
  if (this.mode !== "chat") await this.chooseMode("chat");
  if (this.disposed || nav !== this.chatNavSeq) return;
  this.topics?.showInbox();
  this.closeFind();
  if (nav !== this.chatNavSeq) return;
  this.jumpToPrompt(id);
 }
 chatAtBottom() { return this.chatScroll.scrollHeight - this.chatScroll.scrollTop - this.chatScroll.clientHeight <= 8; }
 updateChatJump() {
  // An up jump leaves the tail: only a glide to the tail counts as being there.
  const away = !!this.chat && !(this.chatGlide && this.chatFollowing) && !this.chatAtBottom();
  this.chatSurface.classList.toggle("away-from-tail", away);
  setPillVisible(this.chatJump, away && !this.findOpen);
  const busy = this.mineBusy;
  const canJumpMine = !!this.chat && this.mode === "chat" && !this.findOpen && this.jumpMine;
  const showJumpMine = canJumpMine && (this.paging || busy || hasPreviousMine(this.mineIds(), id => this.drawnRowTop(id), this.chatVisibleTop(), this.lastJumpedMineId));
  setPillVisible(this.chatJumpMine, showJumpMine);
  this.chatJumpMine.disabled = busy;
  this.chatJumpMine.classList.toggle("busy", busy);
  this.chatJumpMine.setAttribute("aria-busy", String(busy));
 }
 /** Cached loaded owner prompt IDs in transcript order, recomputed only when entries or origin marking changes. */
 private mineIds(): readonly string[] {
  if (this.cachedMineEntries !== this.entries || this.cachedMineOwnerMarked !== this.ownerOriginMarked) {
   const ids: string[] = [];
   for (const entry of this.entries) {
    if (isMine(entry, this.ownerOriginMarked)) ids.push(entry.id);
   }
   this.cachedMineEntries = this.entries;
   this.cachedMineOwnerMarked = this.ownerOriginMarked;
   this.cachedMineIds = ids;
   this.cachedMineIdSet = new Set(ids);
  }
  return this.cachedMineIds;
 }
 private isMineId(id: string): boolean {
  this.mineIds();
  return this.cachedMineIdSet.has(id);
 }
 /** Drawn row `id`'s top in scroll coordinates, or null if not currently drawn. */
 private drawnRowTop(id: string): number | null {
  const node = this.chatRow(id);
  return node ? this.chatTop(node) : null;
 }
 /** A row's top in the chat scroller's content coordinates. */
 private chatTop(node: HTMLElement) {
  return node.getBoundingClientRect().top - this.chatScroll.getBoundingClientRect().top + this.chatScroll.scrollTop;
 }
 /** The unobscured top of the chat scroller in content coordinates (just below the floating header). */
 private chatVisibleTop() {
  return this.chatScroll.scrollTop + this.floatingHeaderHeight();
 }
 /** The drawn row `id`, if it is drawn. */
 private chatRow(id: string) {
  const cached = this.drawnRowsById.get(id);
  if (cached && cached.parentElement === this.transcript) return cached;
  return this.transcript.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
 }
 /** The up arrow's tap: jumps immediately to the owner's previous prompt above the view. If the
  *  target prompt is already loaded above the drawn window, widens the window straight to it in
  *  one step (never 40-row incremental reveals); otherwise fetches older server pages until a
  *  prompt is found or history ends, discarding the jump if superseded by another navigation. */
 async jumpToPreviousMine() {
  if (this.mineBusy) return;
  const generation = this.generation, find = this.findGeneration;
  const nav = this.beginChatNav(), readerSeq = this.readerScrollSeq;
  this.promptSeek.cancel();
  const stale = () => this.disposed || generation !== this.generation || find !== this.findGeneration || nav !== this.chatNavSeq || readerSeq !== this.readerScrollSeq || this.findOpen || this.mode !== "chat";
  try {
   for (;;) {
    if (stale()) return;
    const nextId = nextPreviousMine(this.mineIds(), id => this.drawnRowTop(id), this.chatVisibleTop(), this.lastJumpedMineId);
    if (nextId !== null) {
     this.jumpToPrompt(nextId);
     return;
    }
    if (!this.paging) return;
    this.mineBusyNav = nav;
    this.updateChatJump();
    const res = await this.loadEarlier(generation);
    if (res !== "loaded") return;
   }
  } finally {
   if (this.mineBusyNav === nav) {
    this.mineBusyNav = null;
    if (!this.disposed) this.updateChatJump();
   }
  }
 }
 /** Prompt history's Open: its search for the logged prompt in this page's chat. */
 private readonly promptSeek = new PromptSeeker(PROMPT_PAGES);
 /** Prompt history's Open (promptLog.ts): Chat (from Terminal or Topics, as the switch would
  *  choose it), glided to the prompt the row logged when the app sent it once it replied
  *  (PromptSeeker, outlineTarget), loading older pages as the up arrow does; a prompt still
  *  queued or working, typed in the terminal, or interrupted or gone, leaves the chat at its
  *  tail, outlined nowhere. A replied one is looked for only once a read started after the press
  *  landed: the chat starts one unless one started since, and waits at its tail, outlined
  *  nowhere, for the reads started since, however long, until the reader scrolls away; a prompt
  *  that read and the pages behind it do not show, or show in two turns alike, leaves the chat at
  *  its tail. Its read over a pending Refresh carries that Refresh's refusal reset (refreshChat).
  *  An agent without Chat stays on its terminal. `pressed`: the newest chat read started before
  *  the press (selectInteraction). */
 revealPrompt(prompt: OpenedPrompt, pressed: number): Promise<void> {
  if (this.disposed || !this.chatAvailable) return Promise.resolve();
  let generation = this.generation;
  const nav = this.beginChatNav();
  return this.promptSeek.seek({
   prepare: async () => {
    if (this.mode !== "chat") await this.chooseMode("chat");
    if (this.disposed || nav !== this.chatNavSeq) return;
    this.topics?.showInbox();
    this.closeFind();
    generation = this.generation;
   },
   entries: () => this.chat ? this.entries : null,
   hasOlder: () => !!this.oldestCursor,
   // loadEarlierAndReveal tells whether the chat starts over from its newest page ("restarting") or a
   // Refresh's history superseded the page ("superseded"), keeping the reader's row anchored as it pages.
   loadOlder: () => this.loadEarlierAndReveal(generation, false),
   stale: () => this.disposed || generation !== this.generation || nav !== this.chatNavSeq || this.mode !== "chat" || this.findOpen,
   hostMarksOwner: () => this.ownerOriginMarked,
   reading: () => this.chatReading !== null,
   readStarted: () => this.chatPoll,
   readLanded: () => this.chatLandedPoll,
   read: () => { void this.refreshChat(generation); },
   showTail: () => this.glideChatToLatest(undefined, { keepNav: true }),
   show: id => this.jumpToPrompt(id),
  }, prompt, pressed);
 }
 /** The offset the app last gave the chat (scrollChat), as the chat took it; null before any. */
 private chatAuthored: number | null = null;
 /** The reader's place (ChatPlace), as the chat last stood; null with no row to keep it by. */
 private chatPlace: ChatPlace | null = null;
 /** The transcript's children chatResize watches (watchChatRows). */
 private readonly chatWatched = new Set<Element>();
 /** Where a touch on the chat went down (client point), for the direction it then moves in; null
  *  with none down. */
 private chatTouch: { x: number; y: number } | null = null;
 /** Every offset the app gives the chat goes through here (#823): older-page and reveal
  *  anchoring, the reader's place kept, the tail followed, each frame of a glide, Find's reveal.
  *  The offset the chat took (the browser clamps it to the content and rounds it) is recorded, so
  *  the scroll it fires is told from the reader's (readerScrolled), and the reader's place is
  *  noted where it now stands. `to`: the offset, or a write that moves it. */
 private scrollChat(to: number | (() => void), pinRow?: HTMLElement) {
  if (typeof to === "number") this.chatScroll.scrollTop = to; else to();
  this.chatAuthored = this.chatScroll.scrollTop;
  this.noteChatPlace(pinRow);
 }
 /** Notes the reader's place: the first row reaching into the view that keeps it, else the last
  *  one above it, and the stable rows under it. Its renderer tells which rows keep it (drawChat's
  *  data-anchor, by the row's kind; keys stay opaque): a day's mark, Earlier messages, the plan,
  *  the working dots and the lines below the rows never do; a work group does by its key. The
  *  rows stack top to bottom, so the one
  *  reaching into the view is found by halving: a handful of layout reads, however many rows are
  *  drawn. The browser's own scroll anchoring is off on the chat (interaction.css): the app keeps
  *  the place itself (keepChatPlace). When `pinRow` is supplied (a direct prompt jump), anchors
  *  directly to that row so async reflows above never displace it. */
 private noteChatPlace(pinRow?: HTMLElement) {
  if (this.mode !== "chat") return;
  // The transcript holds only the page's own elements (placeRows), all HTML.
  const rows = this.transcript.children as HTMLCollectionOf<HTMLElement>, viewTop = this.chatScroll.getBoundingClientRect().top;
  let at = -1, low = 0;
  if (pinRow && pinRow.parentElement === this.transcript && pinRow.dataset.anchor) {
   for (let i = 0; i < rows.length; i++) if (rows[i] === pinRow) { at = i; low = i; break; }
  }
  if (at < 0) {
   let high = rows.length;
   while (low < high) {
    const mid = (low + high) >> 1;
    if (rows[mid]!.getBoundingClientRect().bottom > viewTop) high = mid; else low = mid + 1;
   }
   at = low;
   while (at < rows.length && !rows[at]!.dataset.anchor) at++;
   if (at === rows.length) { at = low - 1; while (at >= 0 && !rows[at]!.dataset.anchor) at--; }
  }
  if (at < 0) { this.chatPlace = null; return; }
  // A work group or a job's timeline in the view or under its top is also found, once a merge
  // rekeyed it, by the row holding its key (rowHolding, groupMoved): `work` on the place's first row.
  const work = at >= low && rows[at]!.dataset.anchor === "loose";
  const kept = [rows[at]!];
  for (let i = at + 1; i < rows.length && kept.length <= PLACE_FALLBACKS; i++) if (rows[i]!.dataset.anchor === "stable") kept.push(rows[i]!);
  const inside = at >= low && rows[at] !== pinRow ? insideRows(rows[at]!).find(row => row.getBoundingClientRect().bottom > viewTop) : undefined;
  this.chatPlace = {
   session: this.chat?.session_id ?? null, history: this.historyEpoch,
   inside: inside ? { id: inside.dataset.inside!, top: inside.getBoundingClientRect().top - viewTop } : null,
   rows: kept.map((row, i) => ({ id: row.dataset.id!, top: row.getBoundingClientRect().top - viewTop, work: i === 0 && work })),
   end: this.chatContentEnd(viewTop),
  };
 }
 /** Where the transcript's rows end (the bottom of its last child laid out) less `viewTop`: not
  *  the chat's scroll height, which the transcript's least height (a view's worth, interaction.css)
  *  pads past its rows (#852 review). */
 private chatContentEnd(viewTop: number): number {
  for (let node = this.transcript.lastElementChild; node; node = node.previousElementSibling) {
   if (node.getClientRects().length) return node.getBoundingClientRect().bottom - viewTop;
  }
  return 0;
 }
 /** Keeps the reader's place (#824 review): rows above the noted row that grew or shrank since,
  *  in a redraw (a reply streamed, a card answered, an older page drawn above, the paging control
  *  loading, failing or going) or later (an image loaded, markdown reflowed, a block unfolded, the
  *  view narrowed), would move what the reader reads; the offset moves by as much instead, the
  *  app's own write (scrollChat), never the reader's. The place's rows keep it (placeRow); with
  *  none of them drawn, a place in or at a work group is kept by the group's new row (groupMoved),
  *  and any other by where the rows end keeping its distance from the view's top, in the history
  *  the place was noted in only: a Refresh draws the newest page anew, rows that tell nothing of
  *  where the reader was. A transcript of another session (a session rollover, #852 review) keeps
  *  nothing of the old one's place: the offset stays as it was. The browser stops the offset at
  *  the chat's end: rows that do not fill the view, an older page drawn above them, may shift a
  *  little. Not while the chat follows its tail (followChat keeps it there) or a glide owns the
  *  offset (it reads its target every frame). */
 private keepChatPlace() {
  const place = this.chatPlace, s = this.chatScroll;
  if (place === null || this.chatFollowing || this.chatGlide || this.mode !== "chat") return;
  if (place.session !== (this.chat?.session_id ?? null)) return;
  const viewTop = s.getBoundingClientRect().top, kept = this.placeRow(place);
  if (!kept && place.history !== this.historyEpoch) return;
  const moved = kept ? kept.row.getBoundingClientRect().top - viewTop - kept.top : this.groupMoved(place, viewTop) ?? this.chatContentEnd(viewTop) - place.end;
  if (Math.abs(moved) < 0.5) return;
  this.scrollChat(s.scrollTop + moved);
 }
 /** How far the offset moves for a place noted in or at a work group (`work` on its first row)
  *  that is no longer drawn: a merge prepending to its run (an older page, a newest page read
  *  again) rekeyed it, and its disclosures, kept by the old key, closed (#884 review). The group
  *  drawn now whose run holds the old key (rowHolding: still a member, whatever was
  *  prepended or appended since, #892, #900, #901 reviews) comes to the view's top, or stays as far
  *  under it as the group was: the rows' end would keep its distance, the height of what the group
  *  showed open, and put the group screens below the view. Null for any other place, or when that
  *  group is not drawn. */
 private groupMoved(place: ChatPlace, viewTop: number): number | null {
  const noted = place.rows[0]!;
  if (!noted.work) return null;
  const key = rowHolding(this.entries, noted.id);
  if (key === null) return null;
  for (const row of this.transcript.children as HTMLCollectionOf<HTMLElement>) {
   if (row.dataset.id === key) return row.getBoundingClientRect().top - viewTop - Math.max(noted.top, 0);
  }
  return null;
 }
 /** The drawn row that keeps `place`, and the top it was noted at: the first of the place's rows
  *  still drawn, looked for among the transcript's own rows (a work group's steps keep their own
  *  keys inside it, #835 review). */
 private placeRow(place: ChatPlace): { row: HTMLElement; top: number } | null {
  if (place.inside) for (const group of this.transcript.children as HTMLCollectionOf<HTMLElement>) {
   const row = insideRows(group).find(row => row.dataset.inside === place.inside!.id);
   if (row) return { row, top: place.inside.top };
  }
  for (const row of this.transcript.children as HTMLCollectionOf<HTMLElement>) {
   const noted = row.dataset.id ? place.rows.find(n => n.id === row.dataset.id) : undefined;
   if (noted) return { row, top: noted.top };
  }
  return null;
 }
 /** chatResize watches every child of the transcript, so a row resizing after it was drawn keeps
  *  the reader's place (keepChatPlace): the ones this draw added, not the ones it removed. */
 private watchChatRows() {
  const resize = this.chatResize, watched = this.chatWatched;
  if (!resize) return;
  for (const node of watched) if (node.parentElement !== this.transcript) { resize.unobserve(node); watched.delete(node); }
  for (const node of this.transcript.children) if (!watched.has(node)) { resize.observe(node); watched.add(node); }
 }
 /** Whether the chat can move toward its top (`up`), else its end, from where it is. */
 private chatCanScroll(up: boolean): boolean {
  const s = this.chatScroll;
  return up ? s.scrollTop > 0 : s.scrollTop + s.clientHeight < s.scrollHeight - 1;
 }
 /** Whether the chat's offset is the reader's (#823): the chat reports where it is, not who moved
  *  it, so the offset tells. The one the app last wrote (within a pixel), or as much of it as the
  *  chat still holds once its content or view shrank under it (the browser clamps it), is the
  *  app's; a glide writes every frame, so its passing offsets are too. Any other is the reader's:
  *  a wheel, a key, the scrollbar, a touch and its momentum, a selection autoscrolling. No input
  *  event is weighed: a press, drag or key that scrolls nothing moves no reader. The browser's own
  *  scroll anchoring is off on the chat (interaction.css), so only the app anchors it. */
 private readerScrolled(): boolean {
  return this.chatAuthored === null || movedByReader(this.chatScroll, this.chatAuthored);
 }
 /** The chat follows its tail again only at it. */
 private followReader() {
  this.chatFollowing = this.chatAtBottom();
 }
 /** Outlines row `id` for a moment with the arrival brand-ring pulse (.found) once the scroll lands. */
 private pulseFoundRow(id: string) {
  const node = this.chatRow(id);
  if (!node) return;
  node.classList.remove("found"); void node.offsetWidth; node.classList.add("found");
 }
 /** Widens the render window straight to row `id` in one step when it sits above the drawn
  *  window, jumps immediately to it (no slow smooth-scroll glide), pins the anchor on it, and
  *  outlines it for a moment (.found). */
 private jumpToPrompt(id: string) {
  const rows = this.chatRows(), index = rows.findIndex(row => row.id === id);
  if (index >= 0 && index < drawnStart(rows, this.drawFrom)) {
   this.chatFollowing = false;
   this.drawFrom = windowStarting(rows, index);
   this.drawChat(false, true, { skipKeepPlace: true });
  }
  if (!this.chatRow(id)) return;
  this.jumpChatToRow(id, () => this.pulseFoundRow(id));
 }
 /** Jumps the chat instantaneously (`behavior: "auto"` via direct scrollTop) to row `id`'s top
  *  less the 12 px margin and floating header height, preserving live tail-follow when clamped at
  *  the tail and suppressing competing `followReader` / `checkTop` / `keepChatPlace` effects
  *  while the jump settles. */
 jumpChatToRow(id: string, onLand?: () => void) {
  const scroll = this.chatScroll;
  const node = this.chatRow(id);
  if (!node) return;
  this.stopChatGlide();
  this.lastJumpedMineId = this.isMineId(id) ? id : null;
  const maxScroll = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
  const to = Math.max(0, Math.min(this.chatTop(node) - 12 - this.floatingHeaderHeight(), maxScroll));
  const settleSeq = ++this.jumpSettleSeq;
  this.jumpingToRow = true;
  this.jumpSettling = true;
  this.topReached = to <= TOP_SLOP;
  try {
   this.scrollChat(to, node);
   this.chatFollowing = this.chatAtBottom();
  } finally {
   this.jumpingToRow = false;
  }
  requestAnimationFrame(() => {
   if (this.jumpSettleSeq !== settleSeq || !this.jumpSettling) return;
   this.jumpSettling = false;
   if (!this.disposed && this.mode === "chat" && !this.chatGlide) {
    this.chatFollowing = this.chatAtBottom();
    this.updateChatJump();
   }
  });
  this.updateChatJump();
  onLand?.();
 }
 /** `arrived`: what the chat follows to just came in, so it glides there, as with a prompt sent. */
 followChat(arrived = false) {
  if (this.chatFollowing && !this.chatGlide && !this.findOpen && this.mode === "chat") {
   if (arrived && chatMoves()) { this.glideChatToLatest(arrivalGlide(), { keepNav: true }); return; }
   this.scrollChat(this.chatScroll.scrollHeight);
  }
  this.updateChatJump();
 }
 /** Whether the chat followed its end when the reader last began to open or fold a message
  *  (`now`), or did before they opened one (`before`). Their own scrolling clears both. */
 private heldAtEnd = { now: false, before: false };
 /** The reader opens or folds a message: the chat holds still, so the text grows down from where
  *  they read. Once it has its size the chat follows its end again if it is there. After a fold it
  *  also does if it followed until then, whatever came in meanwhile, or if the message was opened
  *  from the end and only its short text's extra lines keep the end out of view. */
 private holdChat(opening: boolean): ChatHold {
  const s = this.chatScroll;
  this.stopChatGlide();
  this.heldAtEnd.now = this.chatFollowing; this.heldAtEnd.before ||= this.chatFollowing;
  this.chatFollowing = false; this.noteChatPlace();
  this.updateChatJump();
  const top = s.scrollTop;
  return {
   measured: () => { if (s.scrollTop !== top) this.scrollChat(top); },
   over: text => {
    // The reader's own scroll meanwhile put a fresh, empty note in its place.
    const held = this.heldAtEnd, lines = text ? 2 * parseFloat(getComputedStyle(text).lineHeight) || 0 : 0;
    if (!opening && (held.now || held.before && s.scrollHeight - s.scrollTop - s.clientHeight <= lines + 8)) {
     this.chatFollowing = true; this.followChat(true);
    } else this.followReader();
    this.updateChatJump();
   },
  };
 }
 /** The chat jump button's tap (ChatView.swift:636-639), ChatScrollPosition.animateToLatest
  *  (ChatScrollPosition.swift:42-57): from more than two screens away it first snaps to one
  *  screen above the tail, then glides the last screen in 0.3 s ease-out. The tail counts as
  *  reached at once, so the button and the composer fade go now and following resumes.
  *  Reduce Motion (a 0 s glide) jumps. */
 glideChatToLatest(motion?: { seconds: number; curve: (x: number) => number }, options?: { keepNav?: boolean }) {
  const scroll = this.chatScroll, seconds = motion ? motion.seconds : motionSeconds("glide"), curve = motion?.curve ?? easeOut;
  const bottom = () => scroll.scrollHeight - scroll.clientHeight;
  if (!options?.keepNav) this.beginChatNav();
  this.stopChatGlide(); this.chatFollowing = true; this.lastJumpedMineId = null; this.jumpSettling = false;
  if (!seconds || Math.abs(bottom() - scroll.scrollTop) <= 0.5) { this.followChat(); return; }
  // Written even where it stands, so the glide starts from the app's own offset: any other is the
  // reader's from here on, and ends it.
  this.scrollChat(bottom() - scroll.scrollTop > 2 * scroll.clientHeight ? bottom() - scroll.clientHeight : scroll.scrollTop);
  const hidden = () => this.findOpen || this.mode !== "chat";
  glideToEnd(scroll, { seconds, curve }, {
   left: () => hidden() || this.readerScrolled(),
   write: top => this.scrollChat(top),
   frame: id => { this.chatGlide = id; },
   over: landed => {
    if (landed) this.followChat();
    else if (!hidden()) { this.followReader(); this.updateChatJump(); }
   },
  });
  this.updateChatJump();
 }
 stopChatGlide() { cancelAnimationFrame(this.chatGlide); this.chatGlide = 0; }
 /** Shown while the reader is scrolled back from the live tail and hidden at it
  *  (`!terminalAtTail`, HerdrApp.swift:5856, GuestPaneView.swift:470). xterm's viewport is
  *  at the tail when its top row is the buffer's base. */
 updateTerminalJump() {
  const buffer = this.terminal?.buffer.active;
  setPillVisible(this.terminalJump, !!buffer && buffer.viewportY < buffer.baseY);
 }
 /** Symmetric with jumpTerminalToTail: sends Ctrl+Home to an alternate-screen or mouse-mode app
  *  (or when no local scrollback/history exists, preserving app-key semantics on ordinary herdr
  *  where alternate screen isn't signaled in-band), and scrolls local scrollback to the top when
  *  normal-buffer history is present. */
 jumpTerminalToTop() {
  const term = this.terminal;
  if (!term) return;
  this.setCtrl(false);
  const appScrolls = term.buffer.active.type === "alternate" || term.modes.mouseTrackingMode !== "none";
  // Polled redraws don't signal alternate-buffer entry. The current host
  // depth, not cached shell rows, tells us whether the app owns the key.
  const hasLocalHistory = this.hostGrid ? this.hostHasHistory : term.buffer.active.baseY > 0 || !!this.historyCursor;
  if (this.terminalTyping && !this.sending && (appScrolls || !hasLocalHistory)) {
   this.noteTerminalTyping();
   this.queueTerminalInput("\x1b[1;5H");
  }
  if (this.hostGrid && !hasLocalHistory) term.scrollToBottom();
  else if (term.buffer.active.type === "normal") {
   term.scrollToTop();
   if (this.historyCursor) {
    this.historyArmed = true;
    this.historyRetryAt = 0;
    this.pendingHistoryScroll = "top";
    void this.olderTerminal();
   }
  }
  this.updateTerminalJump();
 }
 /** LiveTerminalView.jumpToTail (LiveTerminalView.swift:1870-1916), not animated: a mouse-mode
  *  or alternate-screen agent keeps its own viewport, so the owner sends it Ctrl+End; a guest
  *  is view-only and sends nothing. The local scrollback returns to the tail either way, which
  *  is where native's (wheel-forwarding) view already is in the Ctrl+End case. */
 jumpTerminalToTail() {
  const term = this.terminal;
  if (!term) return;
  this.pendingHistoryScroll = null;
  if (this.terminalTyping && (term.buffer.active.type === "alternate" || term.modes.mouseTrackingMode !== "none")) this.queueTerminalInput("\x1b[1;5F");
  term.scrollToBottom();
  this.updateTerminalJump();
 }
 dismissChatSheets() {
  this.subagentSheet?.close(); this.ciSheet?.dialog.close(); this.questionSheet?.close(); this.noteSheet?.close(); this.selectionSheet?.close();
  this.agentPromptHistoryDialog?.close(); this.agentPromptHistoryDialog = null;
  this.guestShareSheet?.close(); this.guestShareSheet = null;
  this.messageMenu = null;
 }
 stopSurface() {
  this.promptHistoryControlGen++;
  if (this.allAgentsPromptLogButton) {
   removePromptLogButton(this.allAgentsPromptLogButton);
   this.allAgentsPromptLogButton.remove();
   this.allAgentsPromptLogButton = null;
  }
  const kept = this.tools?.dispose();
  if (kept) { if (this.toolsKey) keepPanel(this.toolsKey, kept); else discardPanel(kept); }
  this.inlinePages.dispose();
  this.toolTerminals?.dispose(); this.toolTerminals = undefined;
  closeWriter(); this.generation++; this.beginChatNav(); this.promptSeek.cancel();
  clearInterval(this.statusTimer);
  this.dismissChatSheets();
  this.askRecovery.clear();
  this.editor?.dispose(); this.editor = null;
  this.stopFileDrop?.(); this.stopFileDrop = null;
  this.stopClipboardPaste?.(); this.stopClipboardPaste = null;
  this.chatResize?.disconnect(); this.chatResize = null; this.chatWatched.clear(); this.stopChatGlide();
  this.prompts.dispose();
  this.slash?.dispose();
  this.signIn?.dispose();
  this.dictation.dispose();
  this.listenPlayer?.dispose(); this.listenPlayer = null;
  this.offListenSettings?.(); this.offListenSettings = null;
  this.composerResize?.disconnect(); this.composerResize = null;
  this.modeResize?.disconnect(); this.modeResize = null;
  this.column.dispose();
  clearTimeout(this.refreshTimer); this.refreshTimer = undefined; this.refreshTimerDelay = 0;
  this.clearChatRecoveryTimer(); this.chatRecoveryNeeded = false; this.chatRecoveryInFlight = false; this.chatRecoveryDirty = false;
  this.clearColdCiDeadlineTimer();
  clearInterval(this.subagentTick); this.subagentTick = undefined;
  clearInterval(this.reviewTick); this.reviewTick = undefined;
  this.ciCheckLiveCards.clear();
  if (this.ciCheckTick !== undefined) { window.clearInterval(this.ciCheckTick); this.ciCheckTick = undefined; }
  clearTimeout(this.resizeTimer);
  clearTimeout(this.historyTimer); this.historyRequest++;
  this.terminalReplaceSeq++;
  this.setTerminalState({ kind: "closed" });
  this.terminalID = "";
  clearTimeout(this.terminalStatusTimer); this.terminalStatusTimer = undefined;
  this.terminalStatus = "";
  this.terminalStatusKind = "";
  this.resize?.disconnect(); this.resize = null;
  this.fitTerminal = null;
  this.lastSentTerminalSize = null;
  this.prunePaneMutationQueue({ mode: "teardown" });
  this.terminalPasteActive = false;
  this.prediction?.dispose(); this.prediction = null;
  this.disposeTerminal(); this.fit = null;
 }
 suspendForReconnect() {
  if (this.disposed || this.reconnecting) return;
  this.reconnecting = true;
  this.stored(this.draft.flush());
  closeWriter();
  this.generation++;
  this.beginChatNav();
  this.promptSeek.cancel();
  clearInterval(this.statusTimer);
  this.dismissChatSheets();
  this.askRecovery.clear();
  this.dictation.stop();
  this.listenPlayer?.dispose(); this.listenPlayer = null;
  this.inlinePages.dispose();
  this.toolTerminals?.dispose(); this.toolTerminals = undefined;
  this.topics?.dispose();
  clearTimeout(this.refreshTimer); this.refreshTimer = undefined; this.refreshTimerDelay = 0;
  this.clearChatRecoveryTimer(); this.chatRecoveryNeeded = false; this.chatRecoveryInFlight = false; this.chatRecoveryDirty = false;
  this.clearColdCiDeadlineTimer();
  clearInterval(this.subagentTick); this.subagentTick = undefined;
  clearInterval(this.reviewTick); this.reviewTick = undefined;
  if (this.ciCheckTick !== undefined) { window.clearInterval(this.ciCheckTick); this.ciCheckTick = undefined; }
  clearTimeout(this.resizeTimer);
  clearTimeout(this.historyTimer); this.historyRequest++;
  this.terminalReplaceSeq++;
  const oldStreamID = this.terminalID;
  this.terminalID = "";
  this.setTerminalState({ kind: "closed" });
  clearTimeout(this.terminalStatusTimer); this.terminalStatusTimer = undefined;
  this.terminalStatus = ""; this.terminalStatusKind = "";
  this.statusText = ""; this.statusHold = "";
  this.prunePaneMutationQueue({ mode: "teardown" });
  this.clearPendingTerminalInput();
  this.prediction?.reset();
  if (this.terminal) this.terminal.options.disableStdin = true;
  if (oldStreamID) void Desk.stopTerminal(this.token, oldStreamID).catch(() => undefined);
  void Desk.closeAgentView(this.token).catch(() => undefined);
  this.send.disabled = true;
  this.prompts.button.disabled = true;
  this.attach.disabled = true;
  this.keyRow.hidden = true;
  this.setConnectionStatus(RELAY_RECONNECTING);
 }
 dispose() { this.disposed = true; this.stopMcpAppNames?.(); this.stopMcpAppNames = null; this.paneSends.clear(); this.verifyingSends.clear(); this.earlyPromptOutcomes.clear(); this.recoveryBaselineExpired = false; this.statusText = ""; this.terminalStatus = ""; this.terminalStatusKind = ""; this.connectionStatus = ""; this.chatError = ""; this.statusSend = null; this.statusEnterMount = null; this.statusRenderedText = null; this.latestPaneSend = null; this.topics?.dispose(); this.stopSurface(); this.stored(this.draft.flush()); this.queuedSend?.cancel(); this.draft.detach(this.draftView); void Desk.closeAgentView(this.token); }
 /** Topics' text follows the chat's size. */
 textSurface(): TextSurface {
  return this.mode === "terminal" || (this.tools?.docked && (this.terminalSurface.contains(document.activeElement) || !!this.toolTerminals?.containsActiveFocus())) ? "terminal" : "chat";
 }
 private get terminalVisible() {
  return this.mode === "terminal" || (!!this.tools?.docked && (!this.toolTerminals || this.toolTerminals.isAgentSelected));
 }
 handleToolTerminalEvent(event: TerminalEvent) {
  this.toolTerminals?.handleTerminalEvent(event);
 }
 handleToolTerminalChanged(target: AgentTarget, label: string | null) {
  this.toolTerminals?.onTerminalChanged(target, label);
 }
 handleToolTerminalsUpdated(scope: { machineID: string; session: string }, snapshot: { panes: { paneID: string; label: string; cwd?: string; foregroundCwd?: string }[]; supported: boolean; error: unknown | null }) {
  this.toolTerminals?.onTerminalsUpdated(scope, snapshot);
 }
 /** The person typed in the terminal that stands in for an unreadable chat: recovery must not
  *  take it away under them. */
 private noteTerminalTyping() {
  if (this.chatRecoveryNeeded) this.terminalTypedSinceFallback = true;
 }
 applyScopeDirs(dirs: readonly string[]) {
  this.latestScopeDirs = [...dirs];
  this.toolTerminals?.setScopeDirs(this.latestScopeDirs);
 }
 private toolTerminalCapabilities() {
  // A federated pane belongs to another daemon, not this connection's shell registry.
  const canList = !this.plainTerminal && !!this.view && !this.view.guest && !this.view.paneID.includes("/")
   && this.terminalTyping && deskOffers("terminals", "openTerminalView");
  const canCreate = canList && deskOffers("openCreation", "createTerminal", "closeCreation");
  return { canType: this.terminalTyping, canList, canCreate };
 }
 private syncToolTerminalCapabilities() {
  this.toolTerminals?.setCapabilities(this.toolTerminalCapabilities());
 }
 private terminalVisSeq = 0;
 private syncTerminalPollVisibility() {
  if (!this.terminalID || !deskOffers("setTerminalVisible")) return;
  const visible = !this.disposed && !this.reconnecting && this.terminalVisible && !isDocumentHidden();
  const seq = ++this.terminalVisSeq;
  void Desk.setTerminalVisible(this.token, this.terminalID, visible, seq).catch(() => undefined);
 }
 private placeTerminal(opts: { focus?: boolean } = {}) {
  const visible = this.terminalVisible;
  this.terminalSurface.inert = !visible;
  this.terminalSurface.setAttribute("aria-hidden", String(!visible));
  this.terminalSurface.classList.toggle("covered", !visible);
  this.syncTerminalPollVisibility();
  if (!this.mounted) return;
  if (this.tools?.docked && this.toolTerminals) {
   const targetSlot = this.toolTerminals.agentSlot;
   if (visible && this.terminalSurface.parentElement !== targetSlot) {
    targetSlot.append(this.terminalSurface);
    const focus = opts.focus !== false && !this.suppressToolFocus;
    if (!this.terminalOpened) void this.ensureTerminal(this.generation, { focus });
    else if (focus) this.focusTerminal();
   }
  } else if (this.terminalSurface.parentElement !== this.body) {
   this.body.insertBefore(this.terminalSurface, this.chatSurface);
  }
 }
 private syncToolsOverlay() {
  const covered = !!this.tools?.overlays;
  if (this.toolsOverlay === covered) return;
  this.toolsOverlay = covered;
  if (this.toolbar) this.toolbar.inert = covered;
  this.syncOverlayInert();
  this.shownChanged();
 }
 private toolsWouldOverlay(tools?: ChatTools): boolean {
  if (tools?.wouldOverlay) return true;
  const width = root?.clientWidth ?? 0;
  return width > 0 && width <= 839;
 }
 private chatTools() {
  if (this.tools) return this.tools;
  const key = this.toolsKey = this.agentToolKey();
  const saved = key ? toolMemory.get(key) : undefined;
  const caps = this.toolTerminalCapabilities();
  const toolTerminals = this.toolTerminals = new ChatToolTerminals({
   target: this.target,
   agentPaneID: this.view?.paneID ?? this.target.paneID,
   agentTitle: this.view!.heading,
   agentCwd: this.view?.cwd,
   agentScopeDirs: this.latestScopeDirs ?? this.view?.scopeDirs,
   canType: caps.canType,
   canList: caps.canList,
   canCreate: caps.canCreate,
   refreshList: scope => refreshTerminals(scope, { force: true }),
   reconnectAgent: () => { this.streamReconnectAttempts = 0; void this.reconnectTerminal(); },
   expandAgent: () => void this.chooseMode("terminal"),
   onActiveChange: (opts) => { this.placeTerminal(opts); this.renderStatus(); this.relayout(); },
   onSelectionChange: terminalID => { const k = this.agentToolKey(); if (k) toolMemory.rememberTerminal(k, terminalID); },
  });
  if (saved?.terminalID) toolTerminals.restoreTerminal(saved.terminalID);
  const kept = key ? keptPanels.get(key) : undefined;
  if (key) keptPanels.delete(key);
  const tools = this.tools = new ChatTools({
   changed: (opts) => {
    const focus = opts?.focus !== false && !this.suppressToolFocus;
    const open = !tools.element.hidden;
    if (open) {
     this.toolsDismissed = false;
     const k = this.agentToolKey();
     if (k) toolMemory.rememberOpen(k, tools.activeTab, {
      terminalID: toolTerminals.selectedTerminalID,
      previewPath: tools.currentPreviewPath,
      activeTabId: tools.activeTabId,
      openTabs: tools.rememberedTabs,
      expanded: tools.isExpanded,
     });
    }
    if (open && this.sidebar) void this.setSidebar(false);
    this.toolsToggle?.setAttribute("aria-expanded", String(open));
    toolTerminals.setVisible(tools.docked, { focus });
    this.placeTerminal({ focus });
    this.syncToolsOverlay();
    this.renderStatus();
    this.relayout();
    if (!open && focus && hadKeyboardInput() && this.toolsToggle && !this.toolsToggle.hidden) this.toolsToggle.focus();
   },
   closedByUser: () => {
    this.toolsDismissed = true;
    const k = this.agentToolKey();
    if (k) toolMemory.forget(k);
   },
   previewChanged: path => { const k = this.agentToolKey(); if (k) toolMemory.rememberPreview(k, path); },
   tabsChanged: (openTabs, activeTabId) => { const k = this.agentToolKey(); if (k) toolMemory.rememberTabs(k, openTabs, activeTabId); },
   widthChanged: width => { const k = this.agentToolKey(); if (k) toolMemory.rememberWidth(k, width); },
   expandedChanged: expanded => { const k = this.agentToolKey(); if (k) toolMemory.rememberExpanded(k, expanded); },
   scrollChanged: (tabId, scrollTop) => { const k = this.agentToolKey(); if (k) toolMemory.rememberScroll(k, tabId, scrollTop); },
   initialWidth: saved?.width,
   hostId: this.target.machineID,
   paneId: this.view?.paneID ?? this.target.paneID,
   agentName: this.view?.name || this.target.paneID,
   siteSupported: () => Desk.siteSupported(this.token).catch(() => false),
   sitesNeedApp: sitesNeedApp(),
   listSites: async () => {
    try {
     const res = await Desk.siteList(this.token);
     return (res?.sites ?? []) as unknown as import("./siteApiTypes").SiteInfo[];
    } catch {
     return [];
    }
   },
   sendComment: async (message, attachments) => {
    if (this.input.disabled || this.topicOpen || this.sendBlocked() || this.inputFailed) {
     this.composerNote("The composer is unavailable.");
     throw new Error("The composer is unavailable.");
    }
    // Everything attached in the composer goes out with the next message: not with a comment.
    if (this.attachments.length) throw new Error("Send or remove the attached files first.");
    const attachedNames = new Map<string, string>();
    if (attachments.length > 0 && deskOffers("paneAttachBytes")) {
     const scope = this.composerScope();
     for (const att of attachments) {
      try {
       const dataBase64 = await blobToBase64(att.blob);
       const stagedName = await Desk.paneAttachBytes(
        this.token,
        scope,
        att.name,
        att.blob.type || "image/png",
        dataBase64,
       );
       if (stagedName) attachedNames.set(att.name, stagedName);
      } catch {
       // Attachment failed (guest without upload right, size limit, or error):
       // keep going so the comment text is still sent without a false attachment claim.
      }
     }
    }
    const { message: finalMessage } = reconcileCommentAttachments(message, attachedNames);
    // The comment goes out through the one send path, which reads the field. What the user had
    // typed there comes back after it, followed by anything typed while it was going out.
    const typed = this.input.value, draftKey = this.draftKey;
    const show = (text: string) => { this.input.value = text; this.input.dispatchEvent(new Event("input")); };
    show(finalMessage);
    const sent = await this.sendPrompt();
    if (!this.disposed && this.draftKey === draftKey) {
     const since = this.input.value === finalMessage ? "" : this.input.value;
     show([typed, since].filter(Boolean).join("\n"));
    }
    if (sent) return;
    // Nothing went out: the comment stays with its page, so its pictures leave the composer.
    const names = new Set(attachedNames.values());
    for (const file of this.attachments.filter(a => names.has(a.name))) void Desk.paneRemoveAttachment(this.token, this.composerScope(), file.path).catch(() => {});
    throw new Error("The comment was not sent.");
   },
   listFiles: async () => {
    const res = await Desk.chatAgentFiles(this.token, "", 50);
    if (!res.supported) return null;
    const paneId = this.view?.paneID ?? this.target.paneID;
    const hostId = this.target.machineID;
    return (res.files ?? []).map((item): ChatFile => ({
     id: item.id,
     title: item.title,
     path: item.path,
     kind: (item.kind as ChatFileKind) || classifyChatFileKind(item.path, item.mime),
     mime: item.mime,
     size: item.size,
     namedAt: item.namedUnixMs,
     exists: item.exists,
     paneId,
     hostId,
     viewToken: this.token,
    }));
   },
   read: path => Desk.chatFile(this.token, path),
   jump: id => void this.jumpToPromptFromHistory(id),
   latest: () => { this.promptSeek.cancel(); this.closeFind(); this.glideChatToLatest(); },
   reuse: text => {
    if (this.input.disabled || this.topicOpen) { this.composerNote("The composer is unavailable."); return; }
    this.input.value += (this.input.value && !/\s$/.test(this.input.value) ? "\n" : "") + text;
    this.input.dispatchEvent(new Event("input"));
    this.input.focus();
   },
   earlier: async () => {
    const before = this.oldestCursor;
    const outcome = await this.loadEarlier(this.generation, true);
    return outcome === "loaded" && before !== this.oldestCursor;
   },
   terminalView: toolTerminals,
  }, this.view!, root, kept);
  if (saved) {
   tools.prime(saved.tab, saved.previewPath, {
    openTabs: saved.openTabs,
    activeTabId: saved.activeTabId,
    expanded: saved.expanded,
    scrollPositions: saved.scrollPositions,
   });
  }
  this.modeResize?.observe(tools.element);
  tools.update(this.entries, this.paging);
  return tools;
 }
 private ensureToolsToggle() {
  if (this.toolsToggle || !this.toolbar) return;
  const toggle = this.toolsToggle = button("", () => this.chatTools().toggle());
  toggle.className = "tools-toggle icon-button icon-button-round glass glass-control glass-pill";
  toggle.setAttribute("data-glass-lens", "");
  toggle.setAttribute("aria-label", "Chat tools"); toggle.setAttribute("aria-expanded", "false");
  tooltip(toggle, "Chat tools");
  toggle.append(el("span", "tool-icon ti-sidebar"));
  toggle.hidden = this.mode !== "chat" || this.topicOpen;
  this.toolbar.append(toggle);
 }
 agentToolKey(): string | null {
  if (this.disposed || this.plainTerminal || !this.view) return null;
  return agentToolKey({ machineID: this.target.machineID, session: this.target.session, paneID: this.view.paneID });
 }
 refreshAgentFiles() {
  this.tools?.refreshAgentFiles();
 }
 isChatOnScreen(): boolean {
  return !this.disposed && !this.plainTerminal && !!this.view && !!root && !root.hidden && this.mode === "chat" && !this.topicOpen;
 }
 applyToolRequest(request: PaneToolRequest) {
  if (!this.isChatOnScreen()) return;
  this.ensureToolsToggle();
  this.suppressToolFocus = true;
  try {
   this.chatTools().showRequest(request);
  } finally {
   this.suppressToolFocus = false;
  }
 }
 consumePendingToolRequest() {
  if (!this.isChatOnScreen()) return;
  const key = this.agentToolKey();
  if (!key) return;
  const pending = toolRouter.take(key);
  if (pending) {
   this.applyToolRequest(pending);
   return;
  }
  this.restoreRememberedTools(key);
 }
 private restoreRememberedTools(key: string) {
  if (!this.toolsToggle || this.sidebar || !this.isChatOnScreen()) return;
  if (this.tools && !this.tools.element.hidden) return;
  if (this.toolsWouldOverlay(this.tools)) return;
  const plan = toolMemory.planRestore(key);
  // A manual close lasts for this visit, including mode changes and returning from Settings.
  if (plan.kind !== "open" && (this.toolsDismissed || !keepChatToolsOpen())) return;
  this.suppressToolFocus = true;
  try {
   const tools = this.chatTools();
   if (this.toolsWouldOverlay(tools)) return;
   if (plan.kind !== "open") {
    tools.openStartPage({ focus: false });
    return;
   }
   if (plan.openTabs?.length || plan.activeTabId === "start") {
    tools.restoreState(plan);
    return;
   }
   if (plan.tab === "preview") {
    if (!plan.previewPath) return;
    if (tools.hasPreviewPath(plan.previewPath)) tools.openTool("preview", { focus: false });
    else void tools.read(plan.previewPath, undefined, { focus: false });
    return;
   }
   tools.openTool(plan.tab, { focus: false });
  } finally {
   this.suppressToolFocus = false;
  }
 }
 // A saved terminal's view from an older desk carries no list (#531): null is none.
 topicsAvailable(): boolean { return topicsShown(this.topicsCapable, this.topicsOffer, !!this.view?.topicSessions?.length); }
 resolvedChoice(): PageChoice { return resolvedChoice(this.asked, this.chatAvailable, this.topicsAvailable()); }
 mountTopics(view: AgentView) {
  const pane = new TopicsPane({
   token: this.token, guest: view.guest, guestSelf: view.guestSelf ?? "", agentName: view.name,
   harness: view.harness,
   paused: () => !!this.guestPaused,
   ownerDetails: () => this.hasOwnerDetails(),
   topicTranscriptUnsupported: () => this.topicTranscriptUnsupported,
   topicSessions: view.topicSessions,
   renderRow: (row, unfolded, live, topicID, working, old) => this.renderRow(row, unfolded, live, topicID ? { topic: topicID, subagent: "", review: "" } : undefined, working, old),
   agentMessageView: unfolded => this.agentMessageView(unfolded),
   // The Inbox's own cards, drawn into the topic's transcript; a topic's subagents don't open.
   renderPlan: (items, container, session) => this.renderPlan(items, container, session),
   renderSubagents: (agents, container) => this.renderSubagents(agents, container, false),
   renderReviews: (reviews, container, topic) => this.renderReviews(reviews, container, this.opensAgentDetails(), topic),
   renderCiChecks: (checks, container, topic, checkingIds) => this.renderCiChecks(checks, container, this.opensAgentDetails(), topic, checkingIds),
   patchMountedCiChecks: (checks, container, topic, checkingIds) => this.patchMountedCiChecks(checks, container, topic, checkingIds),
   renderOutgoing: message => this.renderOutgoing(message),
   // The sidebar's own header (hide) and a topic's "Topics" (show) ask the page, which owns it.
   setSidebar: open => { if (open !== this.sidebar) void this.setSidebar(open); },
   overlays: () => this.sidebarOverlays(),
   available: () => this.topicsAvailable(),
   focusInbox: () => { if (this.input.isConnected && !this.input.disabled && !this.composerCard?.hidden) this.input.focus(); else this.topicsButton.focus(); },
   focusTopicsButton: () => this.topicsButton.focus(),
   covered: covering => this.topicCovers(covering),
   // The page's one composer, lent to the open topic (null: it closed): placed and sent there.
   composer: target => { this.topicComposer = target; this.placeComposer(); },
   symbol: (name, size, weight) => symbol(name, size, weight),
  });
  this.topics = pane; this.body.append(pane.content);
  pane.setInboxPreview(boardActivity(lastBoard, this.target));
  const container = this.body.parentElement;
  container?.append(pane.sidebar);
  // The layout is the CSS's (topics.css sets --topics-overlay in its container query): a resize or
  // a container change that flips it tells prompt history what is on screen now.
  this.overlaid = this.sidebarOverlays();
  if (container && typeof ResizeObserver !== "undefined") {
   const watch = new ResizeObserver(() => { if (this.disposed) watch.disconnect(); else this.syncOverlay(); });
   watch.observe(container);
  }
 }
 /** Whether the sidebar, were it open, would cover the conversation (a phone) rather than sit beside
  *  it: topics.css's container query sets `--topics-overlay: 1` on the sidebar, the one source. */
 private sidebarOverlays(): boolean {
  const sidebar = this.topics?.sidebar;
  return !!sidebar && getComputedStyle(sidebar).getPropertyValue("--topics-overlay").trim() === "1";
 }
 private overlaid = false;
 private syncOverlay() {
  const overlays = this.sidebarOverlays();
  if (overlays === this.overlaid) return;
  this.overlaid = overlays;
  this.syncOverlayInert();
  this.shownChanged();
 }
 /** A phone's open sidebar lies over the conversation: what it covers (the Inbox or a topic's
  *  conversation, and the composer with its Send) takes no input until the list goes. Beside the
  *  conversation (wide) it covers nothing. The toolbar, outside the body, still puts it away.
  *  Covering ends what would act from under it, as hiding the page does (showInteraction): a
  *  running dictation, whose Stop is now out of reach (its words stay in the field), and the Saved
  *  Prompts menu, which sits outside the body (an open menu or a pending open could still send).
  *  A Save prompt form stays open with what was typed: it sends nothing to the conversation. */
 private syncOverlayInert() {
  const covered = this.toolsOverlay || (this.mode === "chat" && this.sidebar && this.sidebarOverlays());
  if (covered && !this.body.inert) { this.dictation.stop(); this.prompts.closeMenu(); }
  this.body.inert = covered;
 }
 /** The ONE answer to "the Inbox conversation is on screen" (topicsModel.inboxVisible): shown Chat,
  *  no topic or draft over it, no sidebar covering it, the page not hidden. */
 inboxVisible(pageHidden: boolean): boolean {
  return inboxVisible({ chat: !this.disposed && !this.plainTerminal && this.mode === "chat", topicOpen: this.topicOpen, sidebar: this.sidebar, overlays: this.sidebarOverlays(), hidden: pageHidden || this.toolsOverlay });
 }
 /** Every input of inboxVisible (a topic covering, the sidebar opening or closing, the overlay layout
  *  changing) tells prompt history through here. */
 private shownChanged() { if (this === current) shownChatListener(); }
 /** A topic's (or the draft's) conversation now covers the Inbox chat, or leaves it. */
 private topicCovers(covering: boolean) {
  if (this.topicOpen === covering) return;
  this.topicOpen = covering;
  if (this.toolsToggle) this.toolsToggle.hidden = covering || this.mode !== "chat";
  if (covering) this.tools?.hide();
  if (covering) this.body.dataset.topic = "open"; else delete this.body.dataset.topic;
  if (covering && this.findOpen) this.toggleFind(false);
  if (this.findToggle) this.findToggle.hidden = covering;
  this.chatSurface.inert = covering;
  if (covering) this.chatSurface.setAttribute("aria-hidden", "true"); else this.chatSurface.removeAttribute("aria-hidden");
  this.placeComposer();
  this.syncInboxFollow();
  // What shownChat answers changed: Prompt History does not mark covered Inbox replies read.
  this.shownChanged();
  if (!covering && this.inboxWakeDirty && this.mode === "chat") this.wakeChatPoll();
  if (!covering && this.mode === "chat") this.consumePendingToolRequest();
 }
 /** iOS ChatView: the open Inbox follows the list while the agent's suggestions are served (Go decides). */
 private syncInboxFollow() {
  if (this.topics) void Desk.topicsFollowInbox(this.token, this.mode === "chat" && !this.topicOpen).catch(() => undefined);
 }
 /** The agent's topics changed (Go's TopicsChanged): the list, and whether the page offers them;
  *  an agent that stops offering them goes back to Chat (#745 onChange(of: showsTopics)). */
 applyTopics(update: TopicsUpdate) {
  if (!this.topics) return;
  const offered = this.topicsAvailable();
  this.topicsOffer = nextTopicsOffer(this.topicsOffer, update);
  if (update.startFailed?.suggestionID) this.settledSuggestions.delete(update.startFailed.suggestionID);
  this.topics.apply(update);
  // Every list answer reaches the Inbox: the server's state wins over a local Start / Not now line.
  this.listedSuggestions = update.suggestions ?? []; this.suggestionsServed = update.suggestionsServed;
  this.settledSuggestions = yieldSettled(this.settledSuggestions, this.listedSuggestions, update.requestedMs);
  if (this.mode === "chat" && this.chat) this.drawChat(false);
  if (update.startFailed?.problem && this.mode === "chat") this.setStatus(update.startFailed.problem);
  this.topicsButton.hidden = !this.topicsAvailable();
  // Topics withdrawn: the Inbox is the page again, with no topic or draft over it.
  if (!this.topicsAvailable()) this.topics.withdraw();
  this.syncToolbarInset();
  this.positionModeThumb(true);
  const resolved = this.resolvedChoice();
  if (offered !== this.topicsAvailable() && (resolved.mode !== this.mode || resolved.sidebar !== this.sidebar)) void this.switchMode(resolved);
 }
 /** Height of the floating glass header so chat jumps land below it (0 in headless fake-DOM tests). */
 private floatingHeaderHeight(): number {
  return this.toolbar?.offsetHeight ?? 0;
 }
 private syncToolbarInset() {
  const height = this.toolbar?.offsetHeight ?? 0;
  // On the toolbar's parent, which the sidebar and the topic's conversation share with it.
  if (height > 0) this.toolbar?.parentElement?.style.setProperty("--pane-header-inset", `${height}px`);
 }
 private observeToolbar(bar: HTMLElement, modes: HTMLElement) {
  if (typeof ResizeObserver !== "undefined") {
   this.modeResize = new ResizeObserver(() => {
    this.syncToolsOverlay();
    this.syncToolbarInset();
    this.positionModeThumb(true);
   });
   this.modeResize.observe(bar);
   this.modeResize.observe(modes);
  }
  this.syncToolbarInset();
 }
 /** Positions the sliding `.mode-thumb` pill behind the active visible segment (handles 2- and 3-segment layouts). */
 private positionModeThumb(instant = false) {
  const modes = this.modeSwitch;
  if (!modes || modes.hidden) return;
  if (this.modeThumb.parentElement !== modes) modes.prepend(this.modeThumb);
  const active = [this.chatButton, this.terminalButton].find(
   b => b.getAttribute("aria-pressed") === "true" && !b.hidden && b.parentElement === modes,
  );
  if (!active) { delete modes.dataset.thumb; return; }
  const modesRect = modes.getBoundingClientRect();
  const btnRect = active.getBoundingClientRect();
  const width = active.offsetWidth || btnRect.width;
  const left = active.offsetWidth ? active.offsetLeft : Math.max(0, btnRect.left - modesRect.left);
  if (width <= 0) { delete modes.dataset.thumb; return; }
  const snap = instant || modes.dataset.thumb !== "ready" || motionMode() !== "full";
  if (snap) this.modeThumb.style.transition = "none";
  this.modeThumb.style.transform = `translateX(${left}px)`;
  this.modeThumb.style.width = `${width}px`;
  if (snap) { void this.modeThumb.offsetWidth; this.modeThumb.style.transition = ""; }
  modes.dataset.thumb = "ready";
 }
 async chooseMode(pick: "chat" | "terminal") {
  this.topics?.beginNav();
  await this.applyChoice(picked(this.asked, pick));
 }
 /** The Topics sidebar set to `open` (idempotent): the one route of the button, the shortcut and the
  *  sidebar's own hide and show. */
 async setSidebar(open: boolean) {
  await this.applyChoice(withSidebar(this.asked, open));
 }
 /** The Topics button and shortcut: out where it is in, in (over Chat) where it is out. */
 async toggleSidebar() {
  this.topics?.beginNav();
  await this.setSidebar(!(this.mode === "chat" && this.sidebar));
 }
 private async applyChoice(choice: PageChoice) {
  this.asked = choice;
  modeChoices.set(JSON.stringify(this.target), this.asked);
  await this.switchMode(this.resolvedChoice());
 }
 /** `focus`: whether Terminal takes the cursor, as after the user's own press. */
 async switchMode(choice: PageChoice, focus = true) {
  const { mode, sidebar } = choice;
  const generation = this.generation;
  const wasMounted = this.mounted;
  const prevMode = this.mode;
  this.prediction?.reset();
  if (mode !== "chat") { this.promptSeek.cancel(); this.beginChatNav(); }
  this.mode = mode; this.sidebar = sidebar;
  if (this.toolsToggle) this.toolsToggle.hidden = mode !== "chat" || this.topicOpen;
  if (mode !== "chat" || sidebar) this.tools?.hide();
  if (prevMode !== mode) {
   this.chatError = "";
   if (this.statusHold) this.endHold(); else this.setStatus("");
  }
  this.placeComposer();
  if (mode !== "chat") this.dismissChatSheets();
  // Topics is a sidebar over Chat, not a page: its toggle shows whether it is out.
  this.topicsButton.setAttribute("aria-pressed", String(sidebar));
  this.body.dataset.sidebar = sidebar ? "open" : "closed";
  this.topics?.place(mode === "chat", sidebar);
  this.syncInboxFollow();
  this.body.dataset.mode = mode;
  this.updateGuestQuestion();
  this.setCtrl(false);
  this.column.setVisible(mode === "chat");
  this.chatButton.setAttribute("aria-pressed", String(mode === "chat"));
  this.terminalButton.setAttribute("aria-pressed", String(mode === "terminal"));
  this.positionModeThumb(!wasMounted);
  this.chatSurface.hidden = mode !== "chat";
  this.updateChatJump();
  this.placeTerminal();
  this.syncOverlayInert();
  // Prompt History reads what is on screen once mode, sidebar and topic cover agree: told before
  // topics.place restored a retained topic, it saw a bare Inbox and marked its replies read.
  this.shownChanged();
  if (wasMounted && prevMode !== mode && motionMode() !== "still") {
   const surface = mode === "chat" ? this.chatSurface : this.terminalSurface;
   surface?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
  }
  // The Inbox poll runs on while Chat stays selected: only a real mode change stops it (the sidebar
  // opening or closing is not one).
  if (prevMode !== mode) { clearTimeout(this.refreshTimer); this.refreshTimer = undefined; this.refreshTimerDelay = 0; this.clearColdCiDeadlineTimer(); }
  if (!this.mounted) {
   this.mounted = true;
   this.body.append(this.terminalSurface, this.chatSurface, ...this.column.handles, this.column.readout);
   this.openChat(generation);
   if (mode === "terminal") await this.ensureTerminal(generation, { focus: this.initialFocus });
  } else if (mode === "chat") {
   // A chat restored from memory while Terminal showed (openChat draws only in Chat) draws now,
   // at its tail, rather than after the read (review of #212). Retained rows also redraw in place
   // so liveness changes that arrived while hidden (e.g. Stopped while in Terminal) apply immediately.
   // Opening or closing the Topics sidebar leaves the chat as it is.
   if (prevMode !== "chat") {
    if (this.chat) this.drawChat(!this.transcript.querySelector("[data-id]"));
    else this.showChatLoading();
    if (!this.reconnecting) void this.refreshChat(generation);
   }
  } else if (!this.terminalOpened) {
   if (!this.reconnecting) await this.ensureTerminal(generation, { focus });
  } else if (focus && !this.reconnecting && !this.focusInOtherTextField()) {
   this.focusTerminal();
  }
  if (mode === "chat" && !this.topicOpen) this.consumePendingToolRequest();
  this.relayout();
 }
 /** Opens the terminal the first time it is shown (herdrup slow-network fix 6): under Chat its
  *  stream, backfill and input stream would compete with the chat's first page on the link. */
 async ensureTerminal(generation: number, opts: { focus?: boolean } = {}) {
  if (this.terminalOpened || this.disposed || this.reconnecting) return;
  this.terminalOpened = true;
  if (this.guestPaused) await this.replaceTerminal(opts);
  else await this.openTerminal(generation, opts);
 }
 // One opening stream at a time: a manual Refresh while a stream is already opening joins it
 // instead of canceling the healthy replacement stream. A terminal not yet shown opens fresh when shown.
 reconnectTerminal(): Promise<void> {
  if (!this.terminalOpened || this.disposed || this.reconnecting) return Promise.resolve();
  if (this.guestPaused || this.terminalPaused || !this.terminal) {
   return this.replaceTerminal();
  }
  if (this.terminalState.kind === "opening" && this.terminalState.reconnecting) {
   return this.terminalState.promise;
  }
  return this.beginTerminalStream(this.generation, { stopPrevious: true, focusOnReady: false, reconnecting: true });
 }
 /** Single shared stream-opening helper for both initial mount and in-place reconnects. */
 private beginTerminalStream(
  generation: number,
  opts: { streamID?: string; stopPrevious: boolean; focusOnReady: boolean; reconnecting: boolean },
 ): Promise<void> {
  if (this.disposed || this.reconnecting) return Promise.resolve();
  const oldStreamID = opts.stopPrevious ? this.terminalID : "";
  const oldStreamEpoch = this.terminalStreamEpoch;
  const streamID = opts.streamID ?? crypto.randomUUID();
  this.terminalStreamEpoch++;
  this.terminalID = streamID;
  this.hostGrid = false;
  this.resizeRefused = false;
  resetHostGridViewport(this.terminalCanvas, this.terminal, textSize("terminal"));
  this.inputFailed = false;
  if (this.statusHold === "stream") this.endHold();
  this.lastSentTerminalSize = null;
  clearTimeout(this.resizeTimer);
  clearTimeout(this.historyTimer);
  this.historyRequest++;
  this.historyCursor = null;
  this.pendingHistoryScroll = null;
  this.historyLoading = false;
  this.historyArmed = false;
  this.historyRetryAt = 0;
  this.historyButton.hidden = true;
  this.sequence = new TerminalSequence();
  if (opts.reconnecting) {
   this.prediction?.reset();
   this.setTerminalStatus("Reconnecting terminal…", "reconnect");
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  const openingState: Extract<TerminalStreamState, { kind: "opening" }> = {
   kind: "opening",
   streamID,
   promise,
   reconnecting: opts.reconnecting,
   ...(oldStreamID ? { retiringStreamID: oldStreamID, retiringStreamEpoch: oldStreamEpoch } : {}),
  };
  this.setTerminalState(openingState);
  void (async () => {
   try {
    if (oldStreamID) {
     await Desk.stopTerminal(this.token, oldStreamID).catch(() => undefined);
     if (this.terminalState === openingState) {
      delete openingState.retiringStreamID;
      delete openingState.retiringStreamEpoch;
     }
     if (
      this.disposed ||
      generation !== this.generation ||
      this.terminalState.kind !== "opening" ||
      this.terminalState.streamID !== streamID ||
      !this.terminal ||
      this.guestPaused
     ) {
      return;
     }
    }
    await Desk.startTerminal(this.token, streamID);
    if (
     this.disposed ||
     generation !== this.generation ||
     this.terminalState.kind !== "opening" ||
     this.terminalState.streamID !== streamID
    ) {
     return;
    }
    this.setTerminalState({ kind: "ready", streamID });
    this.syncTerminalPollVisibility();
    if (this.terminalStatusKind === "reconnect") this.setTerminalStatus("");
    this.fitTerminal?.();
    if ((opts.focusOnReady || this.needsInitialTerminalFocus) && this.terminalVisible && !this.findOpen && !this.focusInOtherTextField()) {
     this.focusTerminal();
    }
    this.schedulePaneDrain();
   } catch (e) {
    if (
     this.disposed ||
     generation !== this.generation ||
     this.terminalState.kind !== "opening" ||
     this.terminalState.streamID !== streamID
    ) {
     return;
    }
    this.setTerminalState({ kind: "disconnected" });
    if (this.terminalStatusKind === "reconnect") this.setTerminalStatus("");
    this.clearPendingTerminalInput();
    // Refused at the start because the agent isn't running (guest_paused, a chat-scope owner's
    // owner_paused): paused, as when the stream ends for it (frame), not an error line.
    if (this.view?.guest && isGuestPaused(errorText(e))) this.applyGuestAvailability("paused");
    else this.setStatus(errorText(e), "stream");
   }
  })().finally(resolve);
  return promise;
 }
 private focusInOtherTextField(): boolean {
  const active = document.activeElement;
  if (!active || active === this.terminal?.textarea) return false;
  const tag = active.tagName?.toLowerCase();
  return tag === "textarea" || tag === "input" || (active as HTMLElement).isContentEditable === true;
 }
 private focusTerminal() {
  if (!this.terminal) return;
  this.terminal.focus();
  this.needsInitialTerminalFocus = false;
 }
 /** Ends the terminal, remembering its screen first (terminalMemory.ts) when the stream drew one:
  *  every teardown goes through here, so the memory is the latest screen seen (review of #213). */
 disposeTerminal() {
  this.needsInitialTerminalFocus = false;
  if (this.terminal && this.terminalShown) rememberScreen(JSON.stringify(this.target), screenText(this.terminal));
  try { this.webgl?.dispose(); } catch { /* already disposed */ }
  this.webgl = null;
  this.terminal?.dispose(); this.terminal = null;
 }
 async replaceTerminal(opts: { focus?: boolean } = {}) {
  if (this.disposed) return;
  const seq = ++this.terminalReplaceSeq;
  const oldStreamID = this.terminalID;
  this.terminalID = "";
  this.needsInitialTerminalFocus = false;
  this.setTerminalState({ kind: "closed" });
  this.setTerminalStatus("");
  this.lastSentTerminalSize = null;
  clearTimeout(this.resizeTimer);
  clearTimeout(this.historyTimer); this.historyRequest++;
  this.resize?.disconnect(); this.resize = null;
  this.fitTerminal = null;
  this.prediction?.dispose(); this.prediction = null;
  this.disposeTerminal();
  this.clearPendingTerminalInput();
  if (oldStreamID) await Desk.stopTerminal(this.token, oldStreamID).catch(() => undefined);
  if (this.disposed || seq !== this.terminalReplaceSeq) return;
  this.terminalSurface.replaceChildren();
  this.terminalPaused = !!this.guestPaused;
  if (this.guestPaused) {
   // Unmounted while paused, with the centre message in its place (GuestPaneView.swift:441-445, 487-491).
   const { icon, title, detail } = this.guestPaused.center;
   const card = el("div", "guest-home-message guest-paused-message");
   const disc = el("span", "guest-home-message-icon"); disc.append(await symbol(icon, 17, "semibold"));
   if (this.disposed || seq !== this.terminalReplaceSeq) return;
   card.append(disc, el("strong", "", title), el("p", "", detail));
   this.terminalSurface.replaceChildren(card);
   return;
  }
  await this.openTerminal(this.generation, opts);
 }
 async openTerminal(generation: number, opts: { focus?: boolean } = {}) {
  const focus = opts.focus !== false;
  const streamID = crypto.randomUUID();
  this.terminalID = streamID;
  this.needsInitialTerminalFocus = focus;
  const canvas = el("div", "terminal-canvas");
  this.terminalCanvas = canvas;
  this.historyButton.className = "terminal-history-load"; this.historyButton.hidden = true;
  setPillVisible(this.terminalJump, false);
  this.terminalSurface.append(canvas, this.historyButton, this.terminalJump);
  // The screen as last seen, until the stream's first screen replaces it.
  this.terminalShown = false;
  this.lastScreen?.remove();
  const remembered = recallScreen(JSON.stringify(this.target));
  this.lastScreen = remembered ? el("pre", "terminal-last-screen", remembered) : null;
  if (this.lastScreen) { this.lastScreen.setAttribute("aria-hidden", "true"); this.lastScreen.style.fontSize = `${textSize("terminal")}px`; canvas.append(this.lastScreen); }
  const styles = getComputedStyle(document.documentElement);
  loadTerminalSymbols();
  // A guest never types into the terminal: herdr's guest gate refuses pane.send_text, so xterm's
  // input and its own replies (focus reports, DA/DSR) stay off (iOS guests send no terminal input);
  // so does a chat-scope web owner's. A terminal-scope owner's types (applyTerminalTyping).
  // SearchAddon decorations require xterm's proposed decoration API.
  const term = new Terminal({ fontFamily: terminalFontFamily(styles.getPropertyValue("--font-machine")), fontSize: textSize("terminal"), scrollback: HISTORY_ROWS, allowProposedApi: true, theme: terminalTheme, disableStdin: !this.terminalTyping });
  this.terminal = term; this.fit = new FitAddon(); this.search = new SearchAddon(); this.streamGrid = null;
  term.options.linkHandler = { activate: (_event, uri) => { void Desk.openExternalURL(uri).catch(e => { this.setStatus(errorText(e)); }); } };
  term.loadAddon(this.fit); term.loadAddon(this.search);
  this.search.onDidChangeResults(result => {
   if (this.mode === "terminal" && this.findOpen) this.findCount.textContent = result.resultCount ? `${result.resultIndex + 1} of ${result.resultCount}` : "No matches";
  });
  term.loadAddon(new WebLinksAddon((_event, uri) => { void Desk.openExternalURL(uri).catch(e => { this.setStatus(errorText(e)); }); }));
  term.open(canvas);
  term.textarea?.addEventListener("focus", () => { this.needsInitialTerminalFocus = false; });
  term.textarea?.addEventListener("input", () => {
   if (generation !== this.generation || term !== this.terminal) return;
   this.noteTerminalTyping();
  });
  term.textarea?.addEventListener("compositionend", event => {
   if (generation !== this.generation || term !== this.terminal) return;
   if ((event as CompositionEvent).data) this.noteTerminalTyping();
  });
  // Route clipboard text pastes on term.textarea synchronously through term.paste() under a
  // local provenance scope (avoids Chromium's per-listener microtask checkpoint on trusted
  // paste events and eliminates byte-guessing so IME commits stay non-paste while unbracketed
  // 1-char or ESC-prefixed clipboard pastes carry paste provenance).
  canvas.addEventListener("paste", event => {
   if (generation !== this.generation || term !== this.terminal) return;
   if (term.textarea && event.target !== term.textarea) return;
   const text = (event as ClipboardEvent).clipboardData?.getData("text/plain");
   if (!text) return;
   event.preventDefault();
   event.stopPropagation();
   this.noteTerminalTyping();
   this.terminalPasteActive = true;
   try { term.paste(text); } finally {
    if (generation === this.generation && term === this.terminal) this.terminalPasteActive = false;
   }
  }, { capture: true });
  (canvas as HTMLElement & { __terminalText?: () => string }).__terminalText = () => screenText(term);
  try {
   const webgl = new WebglAddon();
   webgl.onContextLoss(() => {
    if (this.webgl === webgl) this.webgl = null;
    try { webgl.dispose(); } catch { /* already disposed */ }
   });
   term.loadAddon(webgl);
   this.webgl = webgl;
  } catch {
   this.webgl = null;
  }
  this.prediction = new TerminalPrediction(term, this.target.machineID);
  const armHistory = () => {
   this.historyArmed = true;
   if (term.buffer.active.baseY === 0 && !this.pendingHistoryScroll) this.pendingHistoryScroll = "up";
   this.updateHistoryPaging(true);
  };
  canvas.addEventListener("wheel", event => { if (event.deltaY < 0) armHistory(); }, { passive: true });
  canvas.addEventListener("touchmove", armHistory, { passive: true });
  canvas.addEventListener("pointerdown", event => {
   if (event.target instanceof Element && event.target.closest(".scrollbar")) armHistory();
  });
  // New output and the reader's own scrolling both move the viewport against the tail.
  term.onScroll(() => { this.updateHistoryPaging(true); this.updateTerminalJump(); });
  term.onWriteParsed(() => {
   this.updateHistoryPaging();
   this.updateTerminalJump();
   if (this.hostGrid || this.resizeRefused) scrollHostGridCursorIntoView(canvas, term, { snapshot: this.hostGrid });
  });
  term.attachCustomKeyEventHandler(e => {
   if (e.defaultPrevented) return false;
   if (e.type === "keydown" && (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "c") { void Desk.gramCopyText(term.getSelection()); return false; }
   if (e.type === "keydown" && e.shiftKey && (e.key === "PageUp" || e.key === "Home")) armHistory();
   return true;
  });
  term.onKey(() => {
   if (generation !== this.generation || term !== this.terminal) return;
   this.noteTerminalTyping();
  });
  term.onData(text => {
   if (generation !== this.generation || term !== this.terminal) return;
   // A host-owned grid is a polled picture without the real cursor: typing keeps the reader's place.
   if (this.resizeRefused && !this.hostGrid) scrollHostGridCursorIntoView(canvas, term, { force: true });
   const isPaste = this.terminalPasteActive;
   this.terminalPasteActive = false;
   if (this.ctrlArmed) { const code = this.controlByte(text); this.setCtrl(false); if (code !== null) text = code; }
   this.queueTerminalInput(text, isPaste);
  });
  const fit = () => {
   if (this.disposed || generation !== this.generation || term !== this.terminal || !this.isTerminalReady() || !canvas.clientWidth) return;
   const activeStreamID = this.terminalID;
   // Once the host owns the grid or refused guest resizing it stays on its own grid: draw that
   // grid and propose nothing more (LiveTerminalView.fitsStreamWidth, GuestPaneView.swift:442).
   if (this.hostGrid || this.resizeRefused) { this.keepStreamGrid(); this.updateHistoryPaging(); this.updateTerminalJump(); return; }
   this.fit?.fit();
   this.updateHistoryPaging(); this.updateTerminalJump();
   // Answered under the scope it was sent under: a refusal from before a scope change (a
   // renewal) says nothing about the new grant (applyOwnerScope).
   const scopeAsked = this.scopeGeneration;
   const prev = this.lastSentTerminalSize;
   if (prev && prev.streamID === activeStreamID && prev.scopeGeneration === scopeAsked && prev.cols === term.cols && prev.rows === term.rows) return;
   const sent = { streamID: activeStreamID, scopeGeneration: scopeAsked, cols: term.cols, rows: term.rows };
   this.lastSentTerminalSize = sent;
   void Desk.terminalSize(this.token, activeStreamID, term.cols, term.rows).catch(e => {
    if (this.lastSentTerminalSize === sent) this.lastSentTerminalSize = null;
    if (generation !== this.generation || activeStreamID !== this.terminalID || scopeAsked !== this.scopeGeneration) return;
    const raw = String(e);
    if (this.view?.guest && refusesResize(raw)) { this.resizeRefused = true; this.keepStreamGrid(); this.updateGuestQuestion(); return; }
    const message = errorText(e);
    if (this.view?.guest && isRelayRateLimited(message)) this.setConnectionStatus(RELAY_RECONNECTING);
    else this.setStatus("Resize: " + message);
   });
  };
  this.fitTerminal = fit;
  this.resize = new ResizeObserver(() => { clearTimeout(this.resizeTimer); this.resizeTimer = window.setTimeout(fit, 120); });
  this.resize.observe(canvas);
  await this.beginTerminalStream(generation, { streamID, stopPrevious: false, focusOnReady: focus, reconnecting: false });
 }
 frame(event: { streamID: string; frame?: ByteFrame; error?: string; inputError?: string; reconnect?: boolean; hostGrid?: boolean }) {
  if (!this.terminal) return;
  const isCurrent = event.streamID === this.terminalID;
  const retiringEpoch = !isCurrent && this.terminalState.kind === "opening" && this.terminalState.retiringStreamID === event.streamID
   ? this.terminalState.retiringStreamEpoch
   : undefined;
  if (!isCurrent && retiringEpoch === undefined) return;
  if (event.inputError) {
   this.prunePaneMutationQueue({
    mode: "retireEpoch",
    maxStreamEpoch: isCurrent ? this.terminalStreamEpoch : retiringEpoch!,
    reason: TERMINAL_WRITE_FAILED_NOTE,
   });
   if (isCurrent) this.prediction?.reset();
   this.setTerminalStatus("Terminal input failed: " + event.inputError, "asyncInputError", TERMINAL_INPUT_WARNING_MS);
   return;
  }
  if (!isCurrent) return;
  if ((this.terminalState.kind !== "opening" && this.terminalState.kind !== "ready") || this.terminalState.streamID !== event.streamID) return;
  if (event.error && this.view?.guest && isGuestPaused(event.error)) {
   this.setTerminalState({ kind: "disconnected" });
   this.clearPendingTerminalInput();
   this.applyGuestAvailability("paused");
   return;
  }
  // herdr ended the stream for a slow or failed reader and asks for a new one (herdr #410):
  // reconnect non-destructively in place with bounded exponential backoff before manual Refresh.
  if (event.error && event.reconnect) {
   const now = Date.now();
   if (now - this.streamReconnectAt > STREAM_RECONNECT_WINDOW_MS) this.streamReconnectAttempts = 0;
   if (this.streamReconnectAttempts < STREAM_RECONNECT_MAX_ATTEMPTS) {
    const delay = STREAM_RECONNECT_DELAYS_MS[this.streamReconnectAttempts]!;
    this.streamReconnectAttempts++;
    this.streamReconnectAt = now;
    this.prediction?.reset();
    this.setTerminalStatus("Reconnecting terminal…", "reconnect");
    const generation = this.generation;
    if (delay === 0) {
     void this.beginTerminalStream(generation, { stopPrevious: true, focusOnReady: false, reconnecting: true });
    } else {
     const timer = setTimeout(() => {
      if (this.disposed || generation !== this.generation || this.terminalState.kind !== "reconnectScheduled" || this.terminalState.timer !== timer) return;
      void this.beginTerminalStream(generation, { stopPrevious: true, focusOnReady: false, reconnecting: true });
     }, delay);
     this.setTerminalState({ kind: "reconnectScheduled", timer });
    }
    return;
   }
  }
  if (event.error) {
   this.prediction?.reset();
   this.setTerminalStatus("");
   this.setStatus("Terminal disconnected: " + event.error, "stream");
   this.setTerminalState({ kind: "disconnected" });
   this.clearPendingTerminalInput();
   this.updateHistoryPaging(true);
   return;
  }
  const f = event.frame; if (!f) return;
  if (!this.sequence.accept(f)) {
   this.prediction?.reset();
   this.setTerminalStatus("");
   this.setStatus("Terminal stream changed. Reconnect to obtain a fresh screen.", "stream");
   this.setTerminalState({ kind: "disconnected" });
   this.clearPendingTerminalInput();
   this.updateHistoryPaging(true);
   return;
  }
  if (f.frame === "ping") return;
  let triggersWriteParsed = false;
  try {
   if (f.frame === "reset") {
    this.lastScreen?.remove(); this.lastScreen = null; this.terminalShown = true;
    this.historyRequest++; this.historyLoading = false; this.historyArmed = false; this.historyRetryAt = 0; this.pendingHistoryScroll = null;
    clearTimeout(this.historyTimer);
    this.prediction?.reset();
    this.terminal.reset();
    this.hostGrid = !!event.hostGrid;
    if (f.cols && f.rows) this.streamGrid = { cols: f.cols, rows: f.rows };
    if (this.hostGrid || this.resizeRefused) this.keepStreamGrid(true);
    else {
     resetHostGridViewport(this.terminalCanvas, this.terminal, textSize("terminal"));
     if (f.cols && f.rows) this.terminal.resize(f.cols, f.rows);
    }
    this.hostHasHistory = !!(f.history_b64 || f.history_cursor);
    if (f.history_b64) { writeResetHistory(this.terminal, bytes(f.history_b64), this.hostGrid); triggersWriteParsed = true; }
    const data = bytes(f.data_b64);
    if (data.length) triggersWriteParsed = true;
    this.terminal.write(data); this.historyCursor = f.history_cursor ?? null;
   } else if (f.frame === "data") {
    const prediction = this.prediction, data = bytes(f.data_b64);
    if (data.length) prediction?.outputReceived();
    if (this.hostGrid) {
     this.hostHasHistory = !!f.history_cursor;
     this.historyCursor = f.history_cursor ?? null;
     this.historyArmed = false;
     this.pendingHistoryScroll = null;
    }
    this.terminal.write(data, () => { if (data.length) prediction?.outputParsed(); });
    triggersWriteParsed = true;
   }
   else if (f.frame === "resize" && f.cols && f.rows) {
    this.streamGrid = { cols: f.cols, rows: f.rows };
    if (this.hostGrid || this.resizeRefused) this.keepStreamGrid();
    else this.terminal.resize(f.cols, f.rows);
   }
   else if (f.frame === "exited") {
    this.prediction?.reset();
    this.setTerminalStatus("");
    this.setStatus("Pane exited.", "stream");
    this.setTerminalState({ kind: "disconnected" });
    this.clearPendingTerminalInput();
   }
  } catch(e) {
   this.prediction?.reset();
   this.setTerminalStatus("");
   this.setStatus("Invalid terminal frame: " + errorText(e), "stream");
   this.setTerminalState({ kind: "disconnected" });
   this.clearPendingTerminalInput();
  }
  if (!triggersWriteParsed) { this.updateHistoryPaging(); this.updateTerminalJump(); }
 }
 /** Keep the host-owned grid on xterm, scaling font down to the readable limit and scrolling
  *  to keep the cursor row in view when the grid exceeds the container. */
 private keepStreamGrid(forceScroll = false) {
  applyHostGridViewport(this.terminalCanvas, this.terminal, this.streamGrid, textSize("terminal"), { force: forceScroll, snapshot: this.hostGrid });
 }
 updateHistoryPaging(schedule = false) {
  const term = this.terminal;
  const nearTop = !!term && this.isTerminalReady() && term.buffer.active.type === "normal" && term.buffer.active.viewportY < term.rows;
  this.historyButton.hidden = !this.historyCursor || !nearTop;
  this.historyButton.disabled = this.historyLoading;
  this.historyButton.textContent = this.historyLoading ? "Loading earlier output…" : "Load earlier output";
  if (!schedule) return;
  clearTimeout(this.historyTimer);
  if (nearTop && this.historyArmed && this.historyCursor && !this.historyLoading && this.terminalVisible && !this.disposed) {
   this.historyTimer = window.setTimeout(() => { void this.olderTerminal(); }, Math.max(300, this.historyRetryAt - Date.now()));
  }
 }
 async olderTerminal() {
  const term = this.terminal, cursor = this.historyCursor;
  if (!term || !this.isTerminalReady() || !cursor || this.historyLoading || !this.terminalVisible || term.buffer.active.type !== "normal" || term.buffer.active.viewportY >= term.rows) return;
  const request = ++this.historyRequest, stream = this.terminalID, seq = this.sequence.seq;
  const current = () => !this.disposed && request === this.historyRequest && term === this.terminal && stream === this.terminalID && cursor === this.historyCursor && (!this.hostGrid || seq === this.sequence.seq);
  this.historyLoading = true; this.updateHistoryPaging();
  try {
   const result = await Desk.terminalHistory(this.token, cursor);
   if (!current()) return;
   if (result.unavailable) { this.historyCursor = null; this.setStatus(`Earlier output: ${result.unavailable}`); return; }
   const page = result.page;
   if (!page) throw new Error("The history response contained no page.");
   this.prediction?.reset();
   const hadScrollback = term.buffer.active.baseY > 0;
   const inserted = await prependTerminalHistory(term, bytes(page.history_b64), current, this.hostGrid);
   if (inserted === null) return;
   const pending = this.pendingHistoryScroll;
   this.pendingHistoryScroll = null;
   if (this.hostGrid) this.historyArmed = false;
   this.historyCursor = inserted === 0 && page.history_b64 ? null : page.cursor ?? null;
   if (inserted > 0) {
    if (pending === "top") term.scrollToTop();
    else if (!hadScrollback && pending === "up") term.scrollLines(-Math.min(inserted, Math.max(3, Math.floor(term.rows / 3))));
    this.updateTerminalJump();
   }
  } catch(error) {
   if (current()) { this.setStatus(`Earlier output: ${errorText(error)}`); this.historyRetryAt = Date.now() + 2000; }
  } finally {
   if (request === this.historyRequest) { this.historyLoading = false; this.updateHistoryPaging(true); }
  }
 }
 renderAttachments() {
  this.attachmentStrip.hidden = this.attachments.length === 0;
  const failed = (error: unknown) => { if (!this.disposed) this.composerNote(errorText(error)); };
  const mode = motionMode();
  const scope = this.composerScope();
  const nextSeen = new Set<string>();
  const chips = this.attachments.map(file => {
   nextSeen.add(file.path);
   const node = composerAttachment(file, this.sending,
    () => { void Desk.paneRemoveAttachment(this.token, scope, file.path).catch(failed); },
    () => { void Desk.paneRetryAttachment(this.token, scope, file.path).catch(failed); },
    deskOffers("paneStagedImage") ? () => Desk.paneStagedImage(this.token, scope, file.path) : undefined);
   if (!this.seenAttachmentPaths.has(file.path) && mode !== "still") {
    const ms = mode === "reduced" ? SPEC.fade.duration : Math.round((motionSeconds("quick") || 0.15) * 1000);
    node.animate?.(
     mode === "full"
      ? [{ opacity: 0, transform: "scale(0.92) translateY(4px)" }, { opacity: 1, transform: "none" }]
      : [{ opacity: 0 }, { opacity: 1 }],
     { duration: ms, easing: "ease-out" },
    );
   }
   return node;
  });
  this.seenAttachmentPaths = nextSeen;
  this.attachmentStrip.replaceChildren(...chips);
  this.relayout();
 }
 async pickFiles(paths?: string[]) {
  if (this.disposed || this.reconnecting || this.sending || this.picking || !this.token) return;
  this.picking = true; this.attach.disabled = true;
  const scope = this.composerScope();
  try { if (paths) await Desk.paneAttachFiles(this.token, scope, paths); else await Desk.panePickFiles(this.token, scope); }
  catch(error) { if (!this.disposed) this.composerNote(errorText(error)); }
  finally { this.picking = false; this.attach.disabled = this.sending || this.composerBlocked; }
 }
 openChat(generation: number) {
  this.entries = []; this.drawFrom = null; this.drawnIndex = 0; this.drawnRowsById.clear(); this.openRows.clear(); this.unfoldedRelays.clear(); this.chat = null; this.chatEpoch++; this.historyEpoch++; this.sendFollow = null; this.outgoing = []; this.olderLoad = "idle"; this.topReached = false; this.lastJumpedMineId = null; this.jumpSettling = false; this.setPaging(undefined, false);
  this.coldCiBudget.reset();
  this.clearColdCiDeadlineTimer();
  this.chatInitialRetrying = false;
  this.chatPlace = null;
  this.chatLandedPoll = 0;
  this.chatResetLanded = null;
  this.answerProblem = null; this.askRecovery.clear(); this.legacyRetrying = null; this.localAnswers.clear(); this.localDismissed.clear();
  this.input.disabled = this.fieldDisabled(); this.send.disabled = this.sending || this.composerBlocked;
  const composer = this.composerCard = el("div", "chat-composer");
  const actions = el("div", "composer-actions");
  this.attach.className = "composer-action";
  this.send.className = "composer-action primary";
  if (!this.plainTerminal) actions.append(this.attach);
  actions.append(this.dictation.button);
  this.send.replaceChildren(composerGlyph("send", 22)); this.send.setAttribute("aria-label", this.plainTerminal ? "Write to terminal" : "Send reply");
  this.prompts.mount(actions); actions.append(this.send);
  this.attachmentStrip.hidden = true;
  composer.append(this.attachmentStrip, this.dictation.strip, this.input, actions);
  if (!this.plainTerminal) {
   this.stopFileDrop = composerFileDrop(composer, paths => { void this.pickFiles(paths); });
   this.stopClipboardPaste = composerClipboardPaste(this.input, () => Desk.panePasteClipboard(this.token, this.composerScope()), error => {
    if (!this.disposed) this.composerNote(errorText(error));
   });
  }
  this.mountSlash();
  this.mountSignIn();
  this.mountKeys();
  const probe = el("div", "composer-text-probe");
  composer.append(probe);
  let wrapped = false;
  let prevHasContent: boolean | null = null;
  const layout = () => {
   if (!this.editor || !composer.isConnected) return;
   const hasContent = this.input.value.trim().length > 0 || this.attachments.length > 0;
   this.send.hidden = !hasContent; this.prompts.button.hidden = hasContent;
   if (prevHasContent !== null && hasContent !== prevHasContent) {
    const mode = motionMode();
    if (mode !== "still") {
     const shown = hasContent ? this.send : this.prompts.button;
     const ms = mode === "reduced" ? SPEC.fade.duration : Math.round((motionSeconds("quick") || 0.15) * 1000);
     shown.animate?.(
      mode === "full"
       ? [{ transform: "scale(0.84)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }]
       : [{ opacity: 0 }, { opacity: 1 }],
      { duration: ms, easing: "ease-out" },
     );
    }
   }
   prevHasContent = hasContent;
   this.slash?.sync();
   this.signIn?.sync();
   this.column.update();
   const width = composer.clientWidth - 26;
   // Lines are counted at the drawn pitch; the field is ComposerStyle.lineHeight per line.
   const lineHeight = COMPOSER_LINE;
   const measure = (w: number) => composerLines(probe, this.input.value, w, COMPOSER_TEXT_PITCH);
   const inline = width - actions.offsetWidth - 4 - (this.slash && !this.slash.button.hidden ? this.slash.button.offsetWidth + 4 : 0);
   wrapped = composerExpanded(false, measure, inline, wrapped);
   const stacked = this.editor!.open || this.attachments.length > 0 || (!this.dictation.strip.hidden && !!this.input.value) || wrapped;
   composer.classList.toggle("expanded", stacked);
   const lines = measure(stacked ? width : inline);
   // Swift gives the writer the warm terminal's room, including its key-row allowance; under a
   // topic, the room its conversation leaves.
   const topic = this.sendsToTopic();
   const room = topic ? topic.room() : this.tools?.docked ? this.chatSurface.clientHeight - 50 : this.terminalSurface.clientHeight;
   this.input.style.height = `${this.editor!.update(lines, room, lineHeight)}px`;
   // Under a topic the composer and its lines sit in the topic's column, in flow.
   if (topic) { composer.style.bottom = ""; this.fitPromptBubbles(); return; }
   // The status caption (Notice=N3) and draft lines sit below the composer: the composer and
   // everything stacked above it rise by their combined height so they never overlap chat or each other.
   const noteHeight = this.status.offsetHeight;
   const unsentHeight = this.composerLines.hidden ? 0 : this.composerLines.offsetHeight;
   const footerHeight = unsentHeight + noteHeight;
   composer.style.bottom = `${footerHeight}px`;
   const composerHeight = composer.offsetHeight + 12 + footerHeight;
   // The chat rises over an open "/" list or sign-in card as over a taller composer.
   this.body.style.setProperty("--slash-base", `${composerHeight}px`);
   this.body.style.setProperty("--composer-height", `${composerHeight + Math.max(this.slash?.height ?? 0, this.signIn?.height ?? 0)}px`);
   this.body.style.setProperty("--note-height", `${noteHeight}px`);
   this.body.style.setProperty("--footer-height", `${footerHeight}px`);
   this.fitPromptBubbles();
  };
  this.editor = new ComposerEditor(composer, this.input, layout);
  this.input.oninput = layout;
  this.relayout = layout;
  this.listenPlayer?.dispose();
  this.offListenSettings?.();
  if (canListenInEnvironment()) {
   initReplyListenerSettings();
   const syncListenEnabled = (enabled: boolean) => {
    this.body.dataset.listenEnabled = enabled ? "true" : "false";
   };
   syncListenEnabled(replyListener.snapshot().enabled);
   this.offListenSettings = replyListener.subscribe(snap => syncListenEnabled(snap.enabled));
   this.listenPlayer = new ChatListenPlayer(
    composer,
    replyListener,
    layout,
    () => openVoiceSettings?.(),
   );
  }
  this.composerResize = new ResizeObserver(layout);
  this.composerResize.observe(composer);
  this.composerResize.observe(this.body);
  this.composerResize.observe(this.chatSurface);
  this.composerResize.observe(this.status);
  this.composerResize.observe(this.composerLines);
  this.chatFollowing = true;
  setPillVisible(this.chatJump, false); setPillVisible(this.chatJumpMine, false);
  // The up arrow sits in the body, over the composer's column (placement C), not in the chat.
  this.renderSleepingBanner();
  this.chatScroll.append(this.transcript); this.chatSurface.append(this.chatScroll, this.sleepingNote, this.chatJump, this.chatStatus.board, this.chatStatus.line); this.body.append(this.chatJumpMine);
  // The glide owns the offset until it lands; it counts as at the tail from the tap. A scroll the
  // app did not write is the reader's (readerScrolled), and ends a prompt history Open in
  // progress (PromptSeeker.readerMoved); the app's own (a page's anchoring, the reader's place
  // kept, a glide, the tail followed) never does. Either way the reader's place is noted first.
  this.chatScroll.onscroll = () => {
   if (this.jumpingToRow) return;
   const moved = this.readerScrolled();
   if (moved) {
    // Keys and the scrollbar send no wheel or press: their scroll ends a glide here.
    this.stopChatGlide();
    this.heldAtEnd = { now: false, before: false };
    this.jumpSettling = false;
    this.lastJumpedMineId = null;
    this.noteReaderScroll();
    this.promptSeek.readerMoved();
   }
   if (!this.jumpSettling) this.noteChatPlace();
   if (!this.chatGlide && !this.jumpSettling) this.followReader();
   this.updateChatJump();
   if (!this.jumpSettling) this.checkTop();
  };
  // The reader's own wheel or press ends a glide still running, rather than fighting it. A
  // vertical wheel up at the top asks for earlier messages again (a page that left the top in view
  // reveals only).
  this.chatScroll.onpointerdown = () => {
   if (!this.chatGlide) return;
   this.stopChatGlide(); this.followReader(); this.updateChatJump();
  };
  // A wheel or a touch aimed at scrolling the chat vertically, the way it can scroll, is the
  // reader's from the event on (#824 review): the browser delivers the scroll it starts later, and
  // a read landing before that must not reveal a pending Open first. A horizontal or Shift wheel
  // and a sideways swipe scroll a table or code block, not the chat (#825 review): the offset
  // check (onscroll) still ends it on any scroll they do cause. Such a wheel at the top asks for no
  // earlier messages either (#835 review).
  this.chatScroll.onwheel = (e: WheelEvent) => {
   if (this.chatGlide) { this.stopChatGlide(); this.followReader(); this.updateChatJump(); }
   if (e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX ?? 0)) return;
   if (this.chatCanScroll(e.deltaY < 0)) { this.jumpSettling = false; this.lastJumpedMineId = null; this.noteReaderScroll(); this.promptSeek.readerMoved(); }
   if (e.deltaY < 0) { this.jumpSettling = false; this.lastJumpedMineId = null; this.checkTop(true); }
  };
  this.chatScroll.addEventListener("touchstart", (e: TouchEvent) => { const t = e.touches[0]; this.chatTouch = t ? { x: t.clientX, y: t.clientY } : null; }, { passive: true });
  this.chatScroll.addEventListener("touchmove", (e: TouchEvent) => {
   const from = this.chatTouch, t = e.touches[0];
   if (from === null || t === undefined) return;
   const dy = t.clientY - from.y;
   if (Math.abs(dy) < TOUCH_SCROLL_PX || Math.abs(dy) <= Math.abs(t.clientX - from.x)) return;
   // A finger moving down moves the chat toward its top.
   if (this.chatCanScroll(dy > 0)) { this.jumpSettling = false; this.lastJumpedMineId = null; this.noteReaderScroll(); this.promptSeek.readerMoved(); }
  }, { passive: true });
  const lift = () => { this.chatTouch = null; };
  this.chatScroll.addEventListener("touchend", lift, { passive: true }); this.chatScroll.addEventListener("touchcancel", lift, { passive: true });
  // A resize keeps the reader's place, or the tail followed, and notes where the chat now stands.
  this.chatResize = new ResizeObserver(() => { this.keepChatPlace(); this.followChat(); this.noteChatPlace(); });
  this.chatResize.observe(this.transcript); this.chatResize.observe(this.chatScroll);
  // In the body, or under the open topic when the page opens on Topics.
  this.placeComposer();
  // The chat as last read draws at once; the first read asks only for what came after it.
  const scope = this.chatMemoryScope();
  const remembered = recallChat(scope, this.target, this.chatWriteTokens[scope]);
  if (remembered) {
   this.chat = remembered.page; this.entries = remembered.entries; this.setPaging(remembered.oldestCursor, false);
   if (this.mode === "chat") this.drawChat();
  }
  if (this.mode === "chat") { this.showChatLoading(); void this.refreshChat(generation); }
 }
 /** Puts "/" in the message box, once the agent is known to take commands and the box is there. */
 private mountSlash() {
  if (!this.slash || !this.composerCard) return;
  this.input.before(this.slash.button); this.body.append(this.slash.drawer);
  this.relayout();
 }
 private mountSignIn() {
  if (!this.signIn || !this.composerCard) return;
  this.body.append(this.signIn.card);
  this.relayout();
 }
 /** The agent's `setup_required`, as the board says it. */
 requireSetup(reason: string) {
  this.setupRequired = reason;
  this.signIn?.require(reason);
 }
 /** A chat with no page yet shows its first page's shape until the read lands (drawChat's
  *  placeRows drops it) or fails (refreshChat). */
 private showChatLoading() {
  if (!this.chat && !this.transcript.firstElementChild) this.transcript.replaceChildren(chatSkeleton());
 }
 /** Refresh (the header's button, ⌘R): the terminal reconnects, Topics reads its list again and
  *  its open topic starts over, and the chat starts over from its newest page (chatRestart):
  *  never from the held cursors, which herdr may have expired. The question's refusal shown at
  *  the press goes once that Refresh's page lands (#571): the form it reloads may be answerable
  *  again, as after ask_form_moved once the Terminal's form is back where it started; its unsent
 *  draft and step stay. A Refresh that fails keeps it (#576), and a newer refusal stays. Over a
 *  failed Chat check it asks for Chat first (#584), and the terminal reconnects only if the
 *  page stays on it (#587). */
 refresh() {
  if (this.disposed || this.reconnecting) return;
  if (this.chatUnknown) void this.recheckChat();
  else if (this.mode === "terminal") { this.streamReconnectAttempts = 0; void this.reconnectTerminal(); }
  else if (this.topicOpen) this.topics?.refresh();
  else { this.setPaging(this.oldestCursor, true); void this.refreshChat(this.generation, this.answerProblem); }
 }
 /** Refresh over a failed Chat check asks again; the first answer to land is taken. A page that
  *  stays on Terminal (no answer again, or one without Chat) reconnects it; one that opens Chat
  *  reads its newest page there, and the hidden terminal stays as it was. */
 async recheckChat() {
  const chat = await Desk.guestChatAvailable(this.token).catch(() => null);
  if (this.disposed || !this.chatUnknown || !this.view || !this.guestModes) return;
  if (chat) await this.acceptChat(this.view, chat, this.guestModes);
  if (!this.disposed && this.mode === "terminal") await this.reconnectTerminal();
 }
 /** The Chat check's answer taken: GuestChat from a web view's one fresh pong, undefined where
  *  there is none to ask (the desktop's own agents, a non-chat harness), null for a check
  *  that failed. Chat, Topics and the owner's up arrow follow it. The arrow is the desktop's;
  *  on the web only an owner link's to a herdr that records the browser's prompts as the
  *  owner's (GuestChat.ownerOrigin): an older owner gate marks them other, and the arrow would
  *  skip them for an older prompt sent from the app (#575). A failed check has neither. */
 async acceptChat(view: AgentView, chat: GuestChat | null | undefined, modes: HTMLElement) {
  this.chatUnknown = chat === null;
  this.lastGuestChat = chat;
  this.clearChatRecoveryTimer();
  this.chatRecoveryNeeded = false;
  this.chatRecoveryInFlight = false;
  this.chatRecoveryDirty = false;
  this.terminalTypedSinceFallback = false;
  const chatAvailable = chatAvailableFor(view.harness, view.guest, view, chat, view.chatUnsupported);
  this.chatAvailable = chatAvailable;
  this.guestTools = !!chat?.guestTools;
  this.syncAttachButton();
  void this.syncPromptHistoryControl();
  this.jumpMine = !view.guest || !!chat?.ownerOrigin;
  this.topicTranscriptUnsupported = !!view.topicTranscriptUnsupported || !!chat?.topicTranscriptUnsupported;
  this.ownerOriginMarked = !!view.transcriptOwnerOrigin || !!chat?.transcriptOwnerOrigin;
  this.transcriptImages = !!view.transcriptImages || !!chat?.transcriptImages;
  this.transcriptWebImages = !!chat?.transcriptWebImages;
  this.gitmootMessageShow = !!view.gitmootMessageShow || !!chat?.gitmootMessageShow;
  if (!this.slash && chatAvailable && !this.plainTerminal && ompHarness(view.harness) && (!!view.agentCommands || !!chat?.agentCommands)) {
   this.slash = new SlashCommands({
    token: this.token, agent: JSON.stringify(this.target), input: this.input,
    offered: () => this.mode === "chat" && !this.topicOpen && !this.input.disabled && !this.composerBlocked && !this.attachments.length,
    working: () => this.agentWorking(),
    openTerminal: () => { void this.chooseMode("terminal"); },
    send: () => { void this.sendPrompt(); },
    reserve: line => {
     this.input.value = line; this.saveDraft();
     const send = this.draft.reserve(line);
     if (send.outcome === "reserved") return send;
     this.composerNote("Couldn't save the draft; not run.", "send");
     return null;
    },
    relayout: () => this.relayout(),
    lastRow: () => this.chatRows().at(-1)?.id ?? "",
    showCard: () => { if (this.mode === "chat") { this.chatFollowing = true; this.drawChat(); } },
   });
   this.mountSlash();
  }
  if (!this.signIn && chatAvailable && !this.plainTerminal && ompHarness(view.harness)) {
   this.signIn = new SignIn({
    token: this.token, agent: JSON.stringify(this.target), served: !!view.agentSignin || !!chat?.agentSignin,
    allowed: () => this.terminalTyping,
    shown: () => this.mode === "chat" && !this.topicOpen && !this.composerBlocked,
    free: () => !this.sendBlocked() && !this.inputFailed,
    files: () => this.attachments.length > 0,
    text: () => this.input.value,
    send: () => { void this.sendPrompt(); },
    sendWaited: (text, send) => { void this.sendPrompt({ text, send }); },
    note: text => this.composerNote(text, "send"),
    openTerminal: () => { void this.chooseMode("terminal"); },
    slash: () => this.slash,
    relayout: () => this.relayout(),
    lastRow: () => this.chatRows().at(-1)?.id ?? "",
    changed: () => { if (this.mode === "chat" && !this.disposed) { this.chatFollowing = true; this.drawChat(); } },
   });
   this.signIn.require(this.setupRequired);
   this.mountSignIn();
  }
  this.topicsCapable = chatAvailable && ompHarness(view.harness) && await Desk.topicsAvailable(this.token).catch(() => false);
  if (this.disposed) return;
  if (this.topicsCapable) this.mountTopics(view);
  if (chatAvailable && !this.plainTerminal && ((!view.guest && !webGuest) || !!chat?.paneShowTool || !!chat?.guestTools)) {
   this.ensureToolsToggle();
  }
  modes.hidden = !chatAvailable && !view.guestGram;
  if (view.guest) {
   this.guestChat = chatAvailable;
   modes.replaceChildren(this.modeThumb, ...(chatAvailable ? (ompHarness(view.harness) ? [this.topicsButton, this.chatButton] : [this.chatButton]) : []), this.terminalButton, ...(this.guestGramButton ? [this.guestGramButton] : []));
  }
  this.asked = chatAvailable ? (modeChoices.get(JSON.stringify(this.target)) ?? choiceOf(defaultChatMode())) : { mode: "terminal", sidebar: false };
  this.topicsButton.hidden = !this.topicsAvailable();
  await this.switchMode(this.resolvedChoice());
  this.syncToolbarInset();
  this.positionModeThumb(true);
  // Ask the agent once whether it has topics (#745 .task): in Chat mode switchMode already
  // kicked off a topics read (via topicsFollow / topicsFollowInbox); only Terminal needs topicsRefresh.
  if (this.topicsCapable && this.mode !== "chat") void Desk.topicsRefresh(this.token).catch(() => undefined);
 }
 /** An awake Claude Code or Codex agent without a readable session answered
  *  `transcript_unsupported`: fall back cleanly to the terminal without an error card or fast
  *  chat polls, and calmly re-check for recovery while the page stays open. Does not overwrite
  *  `modeChoices` so reopening later can use Chat once a session exists. */
 private fallbackToTerminalOnTranscriptUnsupported() {
  this.chatAvailable = false;
  this.topicsCapable = false;
  this.chatError = "";
  this.chatFailed = false;
  this.chatLanded = false;
  this.clearColdCiDeadlineTimer();
  if (!this.chat) this.transcript.querySelector(":scope > .sk-region")?.remove();
  this.topicsButton.hidden = true;
  if (this.toolsToggle) this.toolsToggle.hidden = true;
  if (this.modeSwitch) {
   this.modeSwitch.hidden = !this.view?.guestGram;
   if (this.view?.guest) {
    this.guestChat = false;
    this.modeSwitch.replaceChildren(this.modeThumb, this.terminalButton, ...(this.guestGramButton ? [this.guestGramButton] : []));
   }
  }
  void this.syncPromptHistoryControl();
  this.asked = { mode: "terminal", sidebar: false };
  this.renderStatus();
  void this.switchMode({ mode: "terminal", sidebar: false }, this.initialFocus);
  this.syncToolbarInset();
  this.positionModeThumb(true);
  this.chatRecoveryNeeded = true;
  this.chatRecoveryDirty = false;
  this.terminalTypedSinceFallback = false;
  this.lastChatRecoveryAt = Date.now();
  if (!isDocumentHidden()) this.scheduleChatRecovery(this.generation, CHAT_RECOVERY_INTERVAL_MS);
 }
 private clearChatRecoveryTimer() {
  if (this.chatRecoveryTimer !== undefined) {
   clearTimeout(this.chatRecoveryTimer);
   this.chatRecoveryTimer = undefined;
  }
 }
 private scheduleChatRecovery(generation: number, delayMs: number) {
  this.clearChatRecoveryTimer();
  if (this.disposed || this.reconnecting || this.guestPaused || !this.chatRecoveryNeeded || isDocumentHidden()) return;
  const wait = Math.max(0, delayMs);
  this.chatRecoveryTimer = window.setTimeout(() => {
   this.chatRecoveryTimer = undefined;
   void this.probeChatRecovery(generation);
  }, wait);
 }
 /** Wakes calm external-transcript recovery when the agent's status or session changes. */
 wakeChatRecovery() {
  if (this.disposed || this.reconnecting || this.guestPaused || !this.mounted || !this.chatRecoveryNeeded) return;
  if (isDocumentHidden()) { this.chatRecoveryDirty = true; return; }
  if (this.chatRecoveryInFlight) { this.chatRecoveryDirty = true; return; }
  this.clearChatRecoveryTimer();
  void this.probeChatRecovery(this.generation);
 }
 private async probeChatRecovery(generation: number) {
  if (this.disposed || this.reconnecting || this.guestPaused || !this.chatRecoveryNeeded || generation !== this.generation) return;
  if (isDocumentHidden()) { this.chatRecoveryDirty = true; return; }
  if (this.chatRecoveryInFlight) return;
  this.chatRecoveryInFlight = true;
  this.chatRecoveryDirty = false;
  this.lastChatRecoveryAt = Date.now();
  let transientError = false;
  try {
   // Only whether the chat can be read. Its page lands through refreshChat once Chat shows: a new
   // session drops there what belongs to the old one.
   await Desk.chatTranscript(this.token, "", "", "", "");
   if (this.disposed || this.reconnecting || generation !== this.generation || !this.chatRecoveryNeeded) return;
   this.chatRecoveryNeeded = false;
   this.clearChatRecoveryTimer();
   this.chatAvailable = true;
   const view = this.view;
   if (view && !this.plainTerminal && ((!view.guest && !webGuest) || !!this.lastGuestChat?.paneShowTool || !!this.lastGuestChat?.guestTools)) {
    this.ensureToolsToggle();
   }
   if (this.modeSwitch && view) {
    this.modeSwitch.hidden = false;
    if (view.guest) {
     this.guestChat = true;
     this.modeSwitch.replaceChildren(this.modeThumb, this.chatButton, this.terminalButton, ...(this.guestGramButton ? [this.guestGramButton] : []));
    }
   }
   void this.syncPromptHistoryControl();
   const typingInTerminal = this.terminalTypedSinceFallback || this.input.value.trim().length > 0;
   if (!typingInTerminal) {
    this.asked = modeChoices.get(JSON.stringify(this.target)) ?? choiceOf(defaultChatMode());
    await this.switchMode(this.resolvedChoice());
   }
   this.syncToolbarInset();
   this.positionModeThumb(true);
  } catch (e) {
   if (this.disposed || this.reconnecting || generation !== this.generation || !this.chatRecoveryNeeded) return;
   const message = errorText(e);
   const code = herdrErrorCode(e);
   const permanentRefusal = (e instanceof Error && e.name === "ErrUnsupported")
    || code === "guest_forbidden" || code === "owner_forbidden"
    || code === "unknown_method" || code === "method_not_found";
   if (permanentRefusal) {
    this.chatRecoveryNeeded = false;
    this.clearChatRecoveryTimer();
   } else if (this.view?.guest && isGuestPaused(message)) {
    this.applyGuestAvailability("paused");
   } else if (!isTranscriptUnsupportedError(message)) {
    transientError = true;
   }
  } finally {
   this.chatRecoveryInFlight = false;
   if (!this.disposed && !this.reconnecting && !this.guestPaused && this.chatRecoveryNeeded && generation === this.generation && !isDocumentHidden()) {
    if (this.chatRecoveryDirty && !transientError) {
     this.chatRecoveryDirty = false;
     void this.probeChatRecovery(generation);
    } else {
     this.chatRecoveryDirty = false;
     this.scheduleChatRecovery(generation, CHAT_RECOVERY_INTERVAL_MS);
    }
   }
  }
 }
 // The latest call owns the poll: an earlier reply still in flight is dropped and schedules nothing.
 // `refusal`: the question's refusal a Refresh was pressed over, dropped once this poll's page
 // lands. A read that supersedes one still out carrying one (Open's over a pending Refresh)
 // carries it on, so only that same refusal goes once a page lands.
 async refreshChat(generation: number, refusal: AnswerProblem | null = null, pollFollowUp = false) {
  if (this.disposed || this.reconnecting) return;
  if (refusal) this.readRefusal = refusal; else refusal = this.readRefusal;
  const epoch = this.chatEpoch, poll = ++this.chatPoll;
  if (this.chatRestart) this.newestPoll = poll;
  this.chatReading = poll;
  clearTimeout(this.refreshTimer);
  this.refreshTimer = undefined;
  this.refreshTimerDelay = 0;
  this.chatWakePending = false;
  this.inboxWakeDirty = false;
  try {
   // held_from: the oldest page held, "" once nothing is older (herdr #430). A server without
   // `resent` may re-send a prompt the chat has not loaded: readLive reads the newest page then.
   const stale = () => this.disposed || generation !== this.generation || epoch !== this.chatEpoch || poll !== this.chatPoll;
   const held = this.chatRestart ? null : this.chat;
   const live = await readLive(held, () => ({ entries: this.entries, hasOlder: !!this.oldestCursor }), async after => {
    const read: TranscriptPage = parseTranscriptPage(await Desk.chatTranscript(this.token, after, "", "", after ? this.oldestCursor ?? "" : ""));
    return stale() ? null : read;
   }, () => {
    if (this.disposed || generation !== this.generation || epoch !== this.chatEpoch) return false;
    if (this.cursorExpirySuperseded(poll, held)) return false;
    return this.restartFromNewestPage(generation, stale() ? null : poll);
   });
   if (!live || stale()) return;
   const page = live.page;
   // What the page held before this read, older history included: only the live tail's new user
   // entries can be the send.
   const heldEntries = new Set(this.entries.map(entry => entry.id));
   if (live.reset) {
    this.recoveryBaselineExpired = false;
    this.chatResetLanded = { poll, after: page.after };
    if (this.chat && this.chat.session_id !== page.session_id) {
     this.tools?.reset();
     // A session rollover starts a fresh cold-CI fast-poll budget for the new session.
     this.coldCiBudget.reset();
     this.clearColdCiDeadlineTimer();
     // A session rollover detaches old-session outbox tracking without marking any send matched in
     // transcript or erasing its footer receipt: `renderStatus()` downgrades any live Press Enter
     // button in place according to `enterState` and preserves detached `submitted` receipts even
     // if a transient `chatError` was showing on the previous poll.
     let detachedFallback: PaneSendRecord | null = null;
     for (const o of this.outgoing) {
      const rec = this.paneSends.get(o.id);
      if (rec && rec.tracking === "outbox") {
       rec.tracking = "detached";
       if (rec.receipt === "submitted" || (rec.receipt === "needsEnter" && rec.enterState === "sent")) {
        detachedFallback = rec;
       }
      }
      this.paneSends.delete(o.id);
     }
     this.outgoing = [];
     if (this.statusSend && this.statusSend.tracking === "outbox") this.statusSend.tracking = "detached";
     if (!this.statusSend && detachedFallback && detachedFallback === this.latestPaneSend && this.mode === "chat" && !this.plainTerminal) {
      this.statusSend = detachedFallback;
     }
    }
    // The ask still pending in the same session keeps its unsent answer and where its form
    // stands (#565): Refresh or an expired cursor drops history, not the owner's draft.
    const pending = this.chat?.pending_ask?.id;
    const kept = pending !== undefined && this.chat?.session_id === page.session_id && page.pending_ask?.id === pending ? pending : null;
    if (this.answerProblem?.askID !== kept) this.answerProblem = null;
    this.askRecovery.retainAsk(kept);
    if (this.legacyRetrying?.askID !== kept) this.legacyRetrying = null;
    for (const drafts of [this.localAnswers, this.formStates, this.localFormAnswers, this.localDismissed]) for (const id of drafts.keys()) if (id !== kept) drafts.delete(id);
    this.entries = []; this.drawFrom = null; this.drawnIndex = 0; this.openRows.clear();
    this.lastJumpedMineId = null; this.jumpSettling = false;
    // The page restores paging, and a failed older page's Retry with it: a reader still in the
    // top's region sees it whole (#890), at a place noted in the history it was read in.
    if (this.setPaging(page.before, false)) this.showEarlierWhole();
    this.historyEpoch++;
   }
   // mergeTranscript drops re-sent older history a live page lists (liveEntries), so the send
   // checks below read the merged entries: an old prompt with the same words is not the send.
   this.entries = live.entries; this.chat = page; this.chatFailed = false; this.chatInitialRetrying = false;
   this.tools?.update(this.entries, this.paging);
   if (this.hasOwnerDetails()) this.coldCiBudget.observe(this.coldCiIds(), { countFollowUp: pollFollowUp });
   this.chatLandedPoll = poll;
   if (refusal && this.answerProblem === refusal) this.answerProblem = null;
   // Only a guest of a host older than guest answers is ever withheld an answerable question
   // (ChatView.swift:262-263).
   if (withheldFromCaller(page.pending_ask)) this.refuseAnswers();
   for (const entry of this.entries) {
    if (entry.kind !== "ask") continue;
    if (entry.answer) this.localAnswers.delete(entry.id);
    if (entry.form_answer || entry.form_status) { this.localFormAnswers.delete(entry.id); this.formStates.delete(entry.id); this.localDismissed.delete(entry.id); }
   }
   if (this.sendFollow && sendShown(heldEntries, this.entries)) this.sendFollow = null;
   const working = this.agentWorking();
   this.outgoing = reconcileOutgoing(this.outgoing, heldEntries, this.entries, Date.now(), {
    working,
    onMatched: (id, ambiguousIds) => {
     const rec = this.paneSends.get(id);
     if (rec) {
      rec.tracking = "matched";
      this.paneSends.delete(id);
     }
     for (const ambiguousID of ambiguousIds) {
      const other = this.paneSends.get(ambiguousID);
      if (other) other.recoveryInvalidated = true;
     }
    },
   });
   if (working && this.sendFollow && this.outgoing.length) {
    this.sendFollow = { until: Math.max(this.sendFollow.until, Date.now() + CHAT_SEND_FOLLOW_MS) };
   }
   if (this.statusSend?.tracking === "matched") {
    this.statusSend = null;
   }
   this.connectionStatus = "";
   this.chatError = "";
   this.sleepingTranscriptDegraded = false;
   this.renderStatus();
   if (this.mode === "chat") {
    this.drawChat(true, false);
    // A chat whose rows do not fill the view never scrolls: its top is in view as it lands.
    requestAnimationFrame(() => this.checkTop());
   }
   const scope = this.chatMemoryScope();
   commitChatWrite(this.chatWriteTokens[scope], { page: this.chat, entries: this.entries, oldestCursor: this.oldestCursor });
   this.chatLanded = true;
   this.lastChatLandedAt = Date.now();
   this.shownChanged();
  } catch(e) {
   if (!this.disposed && generation === this.generation && poll === this.chatPoll) {
    if (cursorExpired(e)) this.invalidateRecoveryBaseline();
    const message = errorText(e);
    if (this.hibernation.phase !== "awake" && isTranscriptUnsupportedError(message)) {
     this.sleepingTranscriptDegraded = true;
     this.chatError = "";
     this.renderStatus();
     if (!this.chat) {
      const note = el("div", "sleeping-degraded", "Chat history isn't available while this agent is sleeping on this server.");
      note.dataset.testid = "sleeping-transcript-degraded";
      this.transcript.replaceChildren(note);
     }
     this.chatLanded = false;
    } else if (this.view && externalChatHarness(this.view.harness) && isTranscriptUnsupportedError(message)) {
     this.fallbackToTerminalOnTranscriptUnsupported();
    } else {
     this.chatError = this.view?.guest && isRelayRateLimited(message) ? RELAY_RECONNECTING
      : message.includes("session file could not be found") ? "This conversation could not be found on the machine."
      : "Chat: " + message + " You can switch to Terminal.";
     this.renderStatus();
     if (!this.chatFailed) { this.chatFailed = true; this.clearColdCiDeadlineTimer(); if (this.chat && this.mode === "chat") this.drawChat(false); }
     this.chatLanded = false;
     if (!this.chat) this.transcript.querySelector(":scope > .sk-region")?.remove();
    }
   }
  }
  finally {
   if (this.newestPoll === poll) this.newestPoll = null;
   if (this.chatReading === poll) this.chatReading = null;
   if (poll === this.chatPoll) this.chatInitialRetrying = false;
   if (this.agentPromptHistoryDialog && !this.disposed && generation === this.generation && poll === this.chatPoll) {
    this.paintAgentPromptHistory();
   }
   // The chat's current read settled: what it carried is done (landed) or kept shown (failed).
   if (poll === this.chatPoll) this.readRefusal = null;
   // Only a read still the chat's current one ends Open's wait (a superseded one leaves it).
   if (!this.disposed && generation === this.generation && epoch === this.chatEpoch && poll === this.chatPoll) this.promptSeek.readSettled();
   if (!this.disposed && !this.guestPaused && this.mode === "chat" && generation === this.generation && epoch === this.chatEpoch && poll === this.chatPoll) {
    if (this.chatWakePending && !isDocumentHidden()) {
     this.chatWakePending = false;
     void this.refreshChat(generation);
    } else {
     this.chatWakePending = false;
     const coldIds = this.coldCiIds();
     const delay = this.nextChatPollDelay(coldIds);
     this.refreshTimerDelay = delay;
     this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = undefined;
      this.refreshTimerDelay = 0;
      void this.refreshChat(generation, null, true);
     }, delay);
    }
   }
  }
 }
 /** Whether the idle chat still has active watchers (CI checks, pending reviews, running subagents,
  *  or a needs-you question) that warrant moderate polling instead of the 30 s idle backstop. */
 private hasActiveChatWatch(): boolean {
  if (!this.chatLive()) return false;
  if (this.shownStatus[0] === "needsYou") return true;
  const page = this.chat;
  if (!page) return false;
  if (page.reviews?.some(r => !reviewIsFinished(r))) return true;
  if (page.ci_checks?.some(c => !ciCheckIsFinished(c))) return true;
  if (page.subagents?.some(a => a.status === "running")) return true;
  return false;
 }
 private coldCiIds(): string[] {
  return (this.chat?.ci_checks ?? []).filter(ciCheckIsCold).map(c => c.id);
 }
 /** Atomically snapshots provisional cold CI check IDs and their earliest deadline for this live owner session. */
 private coldCiSnapshot(): ColdCiSnapshot {
  if (!this.hasOwnerDetails() || !this.chatLive()) return { checkingIds: [], nextDeadlineAtMs: null };
  return this.coldCiBudget.snapshot(this.coldCiIds());
 }
 /** Whether the idle chat still has cold CI checks awaiting their initial GitHub fetch within the
  *  bounded fast-poll budget. */
 private hasColdCiWatch(coldIds = this.coldCiIds()): boolean {
  if (!this.hasOwnerDetails() || !this.chatLive()) return false;
  return this.coldCiBudget.needsFastPoll(coldIds);
 }
 private clearColdCiDeadlineTimer() {
  if (this.coldCiDeadlineTimer !== undefined) {
   clearTimeout(this.coldCiDeadlineTimer);
   this.coldCiDeadlineTimer = undefined;
  }
 }
 /** Schedules a presentation-only timer for the earliest provisional cold-CI deadline captured by
  *  the same atomic snapshot used to paint, so mounted CI cards and open sheets always settle to
  *  "Status unknown" at the 8 s cutoff even when a reply lands across the boundary or a read hangs,
  *  without triggering any transcript RPC. */
 private syncColdCiDeadlineTimer(nextDeadlineAtMs: number | null) {
  this.clearColdCiDeadlineTimer();
  if (nextDeadlineAtMs === null || this.disposed || this.mode !== "chat" || !this.hasOwnerDetails() || !this.chatLive()) return;
  const delay = Math.max(0, nextDeadlineAtMs - this.coldCiBudget.nowMs());
  const generation = this.generation, epoch = this.chatEpoch;
  this.coldCiDeadlineTimer = window.setTimeout(() => {
   this.coldCiDeadlineTimer = undefined;
   if (this.disposed || generation !== this.generation || epoch !== this.chatEpoch || this.mode !== "chat") return;
   const checks = this.chat?.ci_checks ?? [];
   const snap = this.coldCiSnapshot();
   this.patchMountedCiChecks(checks, this.chatStatus.board, "", snap.checkingIds);
   this.syncColdCiDeadlineTimer(snap.nextDeadlineAtMs);
  }, delay);
 }
 /** Computes the next transcript poll delay in milliseconds from live working, send-follow, active watchers, and visibility. */
 private nextChatPollDelay(coldIds = this.coldCiIds()): number {
  const now = Date.now();
  const pendingOutgoing = this.outgoing.filter(o => o.state === "sending" || o.state === "submitted" || o.state === "unconfirmed");
  const sendPending = !!this.sendFollow || pendingOutgoing.length > 0;
  const followUntil = Math.max(this.sendFollow?.until ?? 0, ...pendingOutgoing.map(o => o.until));
  return selectChatPollDelay({
   guest: !!this.view?.guest,
   ownerScope: !!this.view?.guest && this.hasOwnerDetails(),
   working: this.agentWorking(),
   sendPending,
   followUntil,
   now,
   activeWatch: this.hasActiveChatWatch(),
   coldCiWatch: this.hasColdCiWatch(coldIds),
   hidden: isDocumentHidden(),
   failed: this.chatFailed,
  });
 }
 /** Immediately wakes a sleeping Chat poll (on board status/activity change, visibility return,
  *  window focus, or returning to an Inbox that missed a wakeup while covered by a topic) by
  *  queueing behind an in-flight read or replacing the scheduled timer. */
 wakeChatPoll() {
  if (this.disposed || this.reconnecting || this.guestPaused || !this.mounted || this.mode !== "chat") return;
  if (isDocumentHidden()) return;
  if (this.topicOpen) { this.inboxWakeDirty = true; this.topics?.wake(); return; }
  this.inboxWakeDirty = false;
  if (this.chatReading !== null) {
   this.chatWakePending = true;
   return;
  }
  if (this.refreshTimer === undefined) return;
  clearTimeout(this.refreshTimer);
  this.refreshTimer = undefined;
  this.refreshTimerDelay = 0;
  void this.refreshChat(this.generation);
 }
 /** Slows polling when the window is occluded and wakes immediately on return to visible. */
 onVisibilityChange() {
  this.syncTerminalPollVisibility();
  this.toolTerminals?.syncPollVisibility();
  if (this.disposed || this.reconnecting || this.guestPaused || !this.mounted) return;
  if (this.chatRecoveryNeeded) {
   if (isDocumentHidden()) {
    this.clearChatRecoveryTimer();
   } else if (this.chatRecoveryDirty || Date.now() - this.lastChatRecoveryAt >= CHAT_RECOVERY_INTERVAL_MS) {
    this.chatRecoveryDirty = false;
    void this.probeChatRecovery(this.generation);
   } else {
    this.scheduleChatRecovery(this.generation, CHAT_RECOVERY_INTERVAL_MS - (Date.now() - this.lastChatRecoveryAt));
   }
  }
  if (this.mode !== "chat") return;
  if (isDocumentHidden()) {
   if (this.refreshTimer !== undefined && this.refreshTimerDelay < CHAT_POLL_IDLE_MS) {
    const generation = this.generation;
    clearTimeout(this.refreshTimer);
    const delay = this.nextChatPollDelay();
    this.refreshTimerDelay = delay;
    this.refreshTimer = window.setTimeout(() => { this.refreshTimer = undefined; this.refreshTimerDelay = 0; void this.refreshChat(generation, null, true); }, delay);
   }
   return;
  }
  this.wakeChatPoll();
 }
 /** Wakes an idle/backed-off poll immediately when the window regains focus. */
 onWindowFocus() {
  if (this.disposed || this.reconnecting || this.guestPaused || !this.mounted || this.mode !== "chat" || isDocumentHidden()) return;
  if (this.topicOpen) { this.inboxWakeDirty = true; this.topics?.wake(); return; }
  if (this.refreshTimer !== undefined && (this.refreshTimerDelay > CHAT_POLL_OWNER_MS || Date.now() - this.lastChatLandedAt >= CHAT_POLL_OWNER_MS)) {
   this.wakeChatPoll();
  }
 }
 /** Rows above the drawn window, loaded or not (as of the last draw: this runs on every scroll). */
 hasEarlier(): boolean {
  return !!this.oldestCursor || this.drawnIndex > 0;
 }
 /** Reaching the top of the chat (ChatView showOlder): the next window of rows already loaded,
  *  else the next older page. A fetch goes when the reader arrives at the top (or wheels up
  *  there): a page that still leaves the top in view reveals only, as on iPhone, so one arrival
  *  never walks the whole history. Then the top offers "Earlier messages" to tap (herdrup-desktop
  *  #239): rows that do not fill the view never scroll, and a touch has no wheel. `force`: the
  *  reader asked again (a wheel up at the top). */
 checkTop(force = false) {
  if (this.disposed || this.mode !== "chat" || !this.chat || this.jumpSettling) return;
  const s = this.chatScroll;
  const at = { scrollTop: s.scrollTop, scrollHeight: s.scrollHeight, clientHeight: s.clientHeight, following: this.chatFollowing, finding: this.findOpen };
  const reached = topAction({ ...at, drawnStart: 0, olderPage: true, load: "idle", fetches: true }) === "fetch";
  const arrived = reached && (force || !this.topReached);
  this.topReached = reached;
  const action = topAction({ ...at, drawnStart: this.drawnIndex, olderPage: this.paging, load: this.chatOlderLoad, fetches: arrived });
  this.earlierOffered = action === "offer";
  if (this.renderEarlier()) this.showEarlierWhole();
  if (action === "reveal") this.revealEarlier();
  else if (action === "fetch") void this.loadEarlierAndReveal(this.generation, false);
 }
 private topReached = false;
 private earlierOffered = false;
 /** The next window of loaded rows above the drawn ones; the row on top stays where it was. */
 revealEarlier() {
  const rows = this.chatRows();
  const start = drawnStart(rows, this.drawFrom);
  if (start === 0) return;
  this.chatFollowing = false;
  this.drawFrom = revealedFrom(rows, start);
  this.drawChat(false);
 }
 /** The older page being read and the generation it was asked for. */
 private olderRead: { generation: number; read: Promise<OlderPage> } | null = null;
 // A background search owns its own progress line. Inserting a second one over
 // the transcript shifts the reader's scroll anchor twice on every page.
 private panelOnlyRead = false;
 private get chatOlderLoad(): OlderLoad {
  return this.panelOnlyRead && this.olderLoad === "loading" ? "idle" : this.olderLoad;
 }
 /** Loads an older page and, once merged, reveals one window above what was drawn before the
  *  fetch (used by scroll-to-top, Earlier messages, and Chat's Retry button). Does not override
  *  a newer navigation command that started while the fetch was in flight. */
 private async loadEarlierAndReveal(generation: number, explicit = false): Promise<OlderPage> {
  const epoch = this.chatEpoch, history = this.historyEpoch;
  const nav = explicit ? this.beginChatNav() : this.chatNavSeq;
  const before = this.chatRows();
  const drawn = before.slice(drawnStart(before, this.drawFrom));
  const res = await this.loadEarlier(generation);
  if (res !== "loaded") return res;
  if (this.disposed || generation !== this.generation || epoch !== this.chatEpoch || history !== this.historyEpoch || this.mode !== "chat") return res;
  if (nav !== this.chatNavSeq) return res;
  this.chatFollowing = false;
  // Every row drawn before may have a new key (rowHolding); the window's top was found again.
  const rows = this.chatRows();
  this.drawFrom = revealedAbove(rows, drawn) ?? revealedFrom(rows, drawnStart(rows, this.drawFrom));
  this.drawChat(false);
  // A page that leaves the top in view offers the next one (checkTop never fetches it itself).
  requestAnimationFrame(() => this.checkTop());
  return res;
 }
 /** Loads the page before the oldest one loaded and merges it into `this.entries` without
  *  imposing a caller rendering or scroll policy (OlderPage): "loaded" when merged, "restarting"
  *  when the chat starts over from its newest page instead, "superseded" when the chat started
  *  its history over while the page was read, else "none". Concurrent callers on the same
  *  generation share one fetch+merge promise and decide explicitly after awaiting whether to
  *  reveal a window, jump, or update the popover. */
 loadEarlier(generation: number, panelOnly = false): Promise<OlderPage> {
  if (this.olderLoad === "loading") {
   if (this.olderRead?.generation !== generation) return Promise.resolve("none");
   if (!panelOnly && this.panelOnlyRead) {
    this.panelOnlyRead = false;
    if (this.renderEarlier()) this.showEarlierWhole();
   }
   return this.olderRead.read;
  }
  if (!this.chat) return Promise.resolve("none");
  if (!this.paging) return Promise.resolve(this.noPage);
  this.panelOnlyRead = panelOnly;
  const held = { generation, read: this.readEarlier(generation, this.chat.session_id) };
  this.olderRead = held;
  void held.read.finally(() => { if (this.olderRead === held) this.olderRead = null; });
  return held.read;
 }
 private async readEarlier(generation: number, session: string): Promise<OlderPage> {
  const epoch = this.chatEpoch, history = this.historyEpoch;
  const current = () => !this.disposed && generation === this.generation && epoch === this.chatEpoch && history === this.historyEpoch && this.chat?.session_id === session;
  this.olderLoad = "loading";
  if (this.renderEarlier()) this.showEarlierWhole();
  if (this.agentPromptHistoryDialog) this.paintAgentPromptHistory();
  try {
   const page: TranscriptPage = parseTranscriptPage(await Desk.chatTranscript(this.token, "", this.oldestCursor!, "", ""));
   if (!current() || page.session_id !== session) {
    if (epoch === this.chatEpoch) {
     this.olderLoad = "idle";
     this.renderEarlier();
     if (this.agentPromptHistoryDialog) this.paintAgentPromptHistory();
    }
    return current() ? this.noPage : "superseded";
   }
   this.olderLoad = "idle";
   const merged = mergeOlder(this.chat!, this.entries, page);
   if (!merged) return this.olderPageInvalid(generation);
   const beforeEntries = this.entries;
   // A Refresh pressed meanwhile still owes its newest page: the cursor goes on unusable.
   this.entries = merged; this.setPaging(page.before, this.chatRestart);
   this.tools?.update(this.entries, this.paging);
   this.syncDrawnAnchorAfterPrepend(beforeEntries);
   const scope = this.chatMemoryScope();
   commitChatWrite(this.chatWriteTokens[scope], { page: this.chat!, entries: this.entries, oldestCursor: this.oldestCursor });
   if (this.agentPromptHistoryDialog) this.paintAgentPromptHistory();
   this.updateChatJump();
   return "loaded";
  } catch (error) {
   if (epoch !== this.chatEpoch) return "superseded";
   // herdr expired the older page's cursor: paging stops, and the chat starts over from its
   // newest page.
   if (cursorExpired(error) && current()) return this.olderPageInvalid(generation);
   const now = current();
   this.olderLoad = now && !this.panelOnlyRead ? "failed" : "idle";
   if (this.renderEarlier()) this.showEarlierWhole();
   if (this.agentPromptHistoryDialog) this.paintAgentPromptHistory();
   return now ? this.noPage : "superseded";
  }
 }
 /** Re-anchors `drawFrom` (if the merge rekeyed the top row) and updates `drawnIndex`
  *  after `loadEarlier()` prepends older rows without immediately redrawing Chat, so scrolling
  *  Chat to the top can reveal the prepended rows even when the older cursor is now exhausted. */
 private syncDrawnAnchorAfterPrepend(beforeEntries: Entry[]) {
  if (this.drawFrom === null) {
   if (this.mode === "chat" && this.chat && this.entries.length) this.drawChat(false);
   return;
  }
  const afterRows = this.chatRows();
  if (!afterRows.length) {
   this.drawFrom = null;
   this.drawnIndex = 0;
   return;
  }
  if (!afterRows.some(row => row.id === this.drawFrom)) {
   const rekeyed = rowHolding(this.entries, this.drawFrom);
   if (rekeyed !== null && afterRows.some(row => row.id === rekeyed)) {
    this.drawFrom = rekeyed;
   } else {
    const beforeRows = this.chatRows(beforeEntries);
    const prevDrawn = beforeRows.slice(drawnStart(beforeRows, this.drawFrom));
    const at = firstDrawnIndex(afterRows, prevDrawn);
    this.drawFrom = at >= 0 ? windowStarting(afterRows, at) : windowStarting(afterRows, afterRows.length - 1);
   }
  }
  this.drawnIndex = drawnStart(afterRows, this.drawFrom);
 }
 /** Cache scope separating desktop owner, web owner, and guest share transcripts. */
 private chatMemoryScope(): ChatMemoryScope {
  if (!this.view?.guest) return "owner";
  return this.ownerScope !== undefined ? "web-owner" : "guest";
 }
 /** The chat's paging state: the oldest page's cursor and whether a restart made it unusable
  *  (chatRestart). Both change only here, and the top's Earlier messages follows at once. True
  *  when the control changed (renderEarlier). */
 private setPaging(cursor: string | undefined, restart: boolean): boolean {
  this.oldestCursor = cursor; this.chatRestart = restart;
  return this.renderEarlier();
 }
 /** An older page can be read: a cursor is held and no restart has made it unusable. */
 private get paging(): boolean { return !!this.oldestCursor && !this.chatRestart; }
 /** What a page that did not load tells: "restarting" while the poll that owns the chat reads its
  *  newest page (Refresh, or a read that started over), from which the chat starts over; else
  *  "none". */
 private get noPage(): OlderPage { return this.newestOwed ? "restarting" : "none"; }
 /** Shared cursor-expiry / history-reset recovery transition: disarms Press Enter receipts
  *  synchronously, stops older-page paging until a newest page lands, and either lets the caller's
  *  active poll perform the newest-page reload (`takeOverPoll`), joins an in-flight newest-page
  *  read (`newestOwed`), or starts a fresh newest-page read. */
 private restartFromNewestPage(generation: number, takeOverPoll: number | null = null): boolean {
  const owed = this.newestOwed;
  this.invalidateRecoveryBaseline();
  this.setPaging(this.oldestCursor, true);
  if (takeOverPoll !== null) {
   this.newestPoll = takeOverPoll;
   return true;
  }
  if (!owed && !this.guestPaused && (this.mode === "chat" || !!this.agentPromptHistoryDialog)) void this.refreshChat(generation);
  return false;
 }
 /** An older page showed the history can't be paged on (its cursor expired, or it shows
  *  handovers otherwise): paging stops and the chat starts over from its newest page, unless the
  *  poll that owns the chat is reading the newest page now (Refresh, or a live read that started
  *  over). A second poll would supersede that one, and Refresh's refusal reset with it (#581);
  *  once that read failed, the chat starts over at once (#582). Either way the chat starts over
  *  from its newest page: "restarting". */
 private olderPageInvalid(generation: number): "restarting" {
  this.olderLoad = "idle";
  this.restartFromNewestPage(generation);
  if (this.agentPromptHistoryDialog) this.paintAgentPromptHistory();
  return "restarting";
 }
 /** The top of the chat as olderLoad says: nothing while idle, the loading line, or the Retry;
  *  idle at the top with older pages left that no scroll will reach, "Earlier messages". It never
  *  moves the offset or notes the place (showEarlierWhole does, for the paging transitions). True
  *  when the control changed. */
 renderEarlier(): boolean {
  const e = this.earlier;
  const load = this.chatOlderLoad;
  const state = !this.paging ? "idle" : load === "idle" && this.earlierOffered ? "offer" : load;
  if (e.dataset.state === state) return false;
  e.hidden = state === "idle";
  e.dataset.state = state;
  if (state === "loading") {
   e.replaceChildren(el("span", "chat-earlier-spinner"), el("span", "", "Loading earlier messages"));
   e.setAttribute("role", "status");
  } else if (state === "failed") {
   e.replaceChildren(Object.assign(button("Couldn't load earlier messages · Retry", () => { this.olderLoad = "idle"; void this.loadEarlierAndReveal(this.generation, true); }), { className: "button-plain button-compact" }));
   e.removeAttribute("role");
  } else if (state === "offer") {
   e.replaceChildren(Object.assign(button("Earlier messages", () => { void this.loadEarlierAndReveal(this.generation, true); }), { className: "button-plain button-compact" }));
   e.removeAttribute("role");
  } else e.replaceChildren();
  return true;
 }
 /** Loading, failing or offering in the region that fetches older pages (TOP_SLOP, checkTop), the
  *  control shows whole (#859): the chat goes to its top, which the control heads (placeRows),
  *  whatever the margins of the rows under it collapse with its own. Called by the paging
  *  transitions that change the control (renderEarlier never moves the offset). Not while the
  *  chat follows its tail or a glide owns the offset. */
 private showEarlierWhole() {
  if (!this.earlier.hidden && this.mode === "chat" && !this.chatFollowing && !this.chatGlide && this.chatScroll.scrollTop <= TOP_SLOP) this.scrollChat(0);
 }
 /** Find closed: Find drew every loaded row, so the window now starts no lower than the row on
  *  screen, which stays where it is (drawChat keeps the reader's place). */
 pinWindowToView() {
  if (!this.chat || this.mode !== "chat") return;
  const rows = this.chatRows();
  this.noteChatPlace();
  const id = this.chatPlace?.rows[0]?.id, index = id === undefined ? -1 : rows.findIndex(row => row.id === id);
  if (index < 0) return;
  this.drawFrom = windowStarting(rows, Math.min(index, drawnStart(rows, this.drawFrom)));
  this.drawChat(false);
 }
 /** The Inbox's rows: the transcript's, with the agent's topic suggestions (herdrup #788). */
 chatRows(entries = this.entries): (ChatRow | SuggestionRow)[] {
  return inboxRows(transcriptRows(entries, this.chat?.working, this.chat?.subagents), this.listedSuggestions, this.settledSuggestions);
 }
 /** A suggestion's card or line, or the "<Title> starts here" mark (ChatTopicSuggestion.swift).
  *  Owner picks 2026-11-24: the card is Before's (1182f1e4) outlined card with the message count's
  *  glyph, Not now and Start as capsules, and a Start or Not now that failed as a faint line in the
  *  card (items 8, 9); "Continued in topic" is the Apple-clean quiet line with the topic's name as a
  *  tinted link (item 10). `interactive`: the Inbox, where Start and Not now act (owner and guest alike). */
 renderSuggestionRow(row: SuggestionRow, interactive: boolean): HTMLElement {
  if (row.kind === "mark") {
   const mark = el("div", "chat-summary chat-suggestion-mark");
   mark.append(el("span", "chat-summary-rule"), el("span", "chat-summary-text", `${suggestionTitle(row.title)} starts here`), el("span", "chat-summary-rule"));
   return mark;
  }
  const s: ChatSuggestion = row.suggestion, title = suggestionTitle(s.title);
  if (s.state === "dismissed") return el("div", "chat-day chat-suggestion-dismissed", dismissedText(s));
  if (s.state === "accepted") {
   const line = el("p", "chat-suggestion-continued-row");
   // A topic's name is a link only while Topics is offered: withdrawn, it is plain text (and a
   // click that was already in flight is refused by openTopic).
   if (s.topicID && this.topicsAvailable()) {
    const topicID = s.topicID, link = el("a", "chat-suggestion-continued", title);
    // The target names the topic (copied or opened elsewhere); a click here opens it in place.
    link.href = `#topic=${encodeURIComponent(topicID)}`; link.onclick = event => { event.preventDefault(); void this.openTopic(topicID); };
    line.append("Continued in topic ", link); return line;
   }
   line.append("Continued in topic ", el("span", "chat-suggestion-continued", title)); return line;
  }
  const card = el("div", "chat-message chat-suggestion-card");
  const head = el("p", "chat-suggestion-title"); head.append("New subject? Start a topic: ", el("strong", "", title));
  card.append(head);
  if (s.reason) card.append(el("p", "chat-suggestion-reason", s.reason));
  if (s.messageCount > 0) { const count = el("p", "chat-suggestion-count"); count.append(chatGlyph("text.bubble", 12, chatTextIcon), el("span", "", carriedText(s.messageCount))); card.append(count); }
  const problem = this.suggestionProblem?.id === s.id ? this.suggestionProblem.message : null;
  if (problem) {
   // In the card (Before, owner picks 2026-11-24, item 9), with its own Dismiss capsule.
   const note = el("div", "chat-suggestion-problem"); note.setAttribute("role", "status");
   const dismiss = button("Dismiss", () => { this.suggestionProblem = null; this.drawChat(false); }); dismiss.className = "chat-suggestion-problem-dismiss button-compact";
   note.append(el("span", "chat-suggestion-problem-text", problem), dismiss);
   card.append(note);
  }
  if (interactive) {
   const busy = this.suggestionBusy !== null;
   const later = button("Not now", () => { void this.settleSuggestion(s.id, false); }); later.className = "button-secondary"; later.disabled = busy;
   const start = button("Start", () => { void this.settleSuggestion(s.id, true); }); start.className = "button-filled"; start.disabled = busy;
   const actions = el("div", "chat-suggestion-actions"); actions.append(later, start); card.append(actions);
  }
  return card;
 }
 /** Start (accept_suggestion, then the topic opens) or Not now (dismiss_suggestion): a local line
  *  shows at once and yields to the server's state (ChatModel.settleLocally). */
 async settleSuggestion(id: string, start: boolean) {
  if (this.suggestionBusy) return;
  const nav = start ? this.topics?.beginNav() : undefined;
  this.suggestionBusy = id; this.suggestionProblem = null; this.drawChat(false);
  let topicID = "";
  try {
   if (start) topicID = await Desk.topicsAcceptSuggestion(this.token, id);
   else await Desk.topicsDismissSuggestion(this.token, id);
   const line = settledLine(id, start ? "accepted" : "dismissed", topicID || undefined, this.listedSuggestions, this.entries, Date.now());
   if (line) this.settledSuggestions.set(id, line);
  } catch (error) {
   this.suggestionProblem = { id, message: (start ? "Couldn't start it: " : "Couldn't set it aside: ") + errorText(error) };
  }
  this.suggestionBusy = null;
  if (this.disposed) return;
  this.drawChat(false);
  if (topicID) void this.openTopic(topicID, nav);
 }
 /** Opens a topic by id in the Topics view. A navigation of the user's (a click on "Continued in
  *  topic", which is `nav` by default) or one an earlier press started (a suggestion's Start, whose
  *  `nav` was captured before its request went out); it carries out only while no newer navigation
  *  happened and Topics is still offered (mayNavigate), else the list alone takes the news. */
 async openTopic(topicID: string, nav = this.topics?.beginNav()) {
  const topics = this.topics;
  const may = () => !this.disposed && nav !== undefined && !!topics && mayNavigate(nav, topics.navSeq(), this.topicsAvailable());
  if (!topics || !may()) return;
  if (!this.sidebar) await this.setSidebar(true);
  if (may()) topics.openTopic(topicID);
 }
 /** Draws the chat's window. `notify`: tell prompt history when the draw adds a reply row
  *  (refreshChat tells it once the read has landed instead). */
 drawChat(follow = true, notify = true, options?: { skipKeepPlace?: boolean }) {
  // Disclosures by their row and place in it, so a row leaving the window and coming back keeps
  // every one's state, whether or not its renderer named it. Build the [data-id] lookup map once
  // so the row loop resolves existing nodes in O(1) instead of scanning the DOM per row.
  const existingById = new Map<string, HTMLElement>();
  for (const node of this.transcript.children) {
   if (!(node instanceof HTMLElement) || !node.dataset.id) continue;
   existingById.set(node.dataset.id, node);
   for (const [key, d] of disclosures(node, node.dataset.id)) if (d.open) this.openRows.add(key); else this.openRows.delete(key);
  }
  const opened = this.openRows;
  const rows = this.chatRows();
  // The window (chatWindow.ts): Find draws every loaded row, so all of them stay searchable; a
  // chat following its tail slides back to the newest rows; the first draw pins the top, so
  // rows arriving at the tail never push out what the reader sees.
  if (!this.findOpen) this.drawFrom = slidWindow(rows, this.drawFrom, follow && this.chatFollowing && !this.chatGlide);
  const windowStart = drawnStart(rows, this.drawFrom);
  // Pin the top (the first draw, or a top row that a merge above replaced) where it is drawn now.
  if (rows.length && (this.drawFrom === null || !rows.some(row => row.id === this.drawFrom))) this.drawFrom = windowStarting(rows, windowStart);
  const start = this.findOpen ? 0 : windowStart;
  this.drawnIndex = start;
  // Prompt history marks a reply read only once its row is drawn: a reply revealed above the
  // window, or drawn as the window slides, may now be one. Published once the rows are placed.
  const drawnBefore = this.drawnReplies, drawnReplies = new Set<string>();
  let drewReply = false;
  for (let i = start; i < rows.length; i++) {
   const row = rows[i]!;
   if (row.kind !== "entry" || row.entry.kind !== "reply") continue;
   drawnReplies.add(row.id);
   drewReply ||= !drawnBefore.has(row.id);
  }
  const now = new Date();
  const live = this.chatLive();
  const showDetails = chatShowDetails();
  const askSteps: { card: HTMLElement; prevHeight: number | null; state: AskFormState }[] = [];
  const askRestores: { askID: string; node: HTMLElement; captured: AskCardFocus; skipControlRestore: boolean }[] = [];
  const oldAskRow = (id: string, exact: HTMLElement | null) =>
   exact ?? existingById.get(id) ?? existingById.get(`pending-ask:${id}`) ?? null;
  const captureAsk = (id: string, oldRow: HTMLElement | null, newRow: HTMLElement) => {
   const state = this.formStates.get(id);
   if (!state?.stepDir) return;
   const oldCard = oldRow?.querySelector<HTMLElement>(".ask-form");
   const newCard = newRow.querySelector<HTMLElement>(".ask-form");
   if (newCard) askSteps.push({ card: newCard, prevHeight: oldCard ? oldCard.getBoundingClientRect().height : null, state });
  };
  const drawn = rowsFrom(rows, start);
  const freeWorking = unshownWorking(drawn, live, this.chat?.working);
  const longer: [old: HTMLElement, now: HTMLElement][] = [];
  const hold = (opening: boolean) => this.holdChat(opening);
  const viewer = this.promptReader();
  const nodes = drawn.map(row => {
   const old = existingById.get(row.id) ?? null;
   const rowLive = row.kind === "work" && row.live && live;
   const rowWorking = rowLive && !showDetails ? freeWorking : null;
   const signature = JSON.stringify(row.kind === "entry" && row.entry.kind === "ask" ? [row, ...this.questionKey(row.entry.id)]
    : row.kind === "entry" && row.entry.kind === "user" ? [rowShown(row, now), viewer, !viewer.guest && isMcpGuestEntry(row.entry) ? mcpAppNames.lookup(row.entry.author_name ?? "") : null]
    : row.kind === "suggestion" ? [row, this.suggestionBusy === row.suggestion.id, this.suggestionProblem?.id === row.suggestion.id ? this.suggestionProblem.message : null, this.topicsAvailable()]
    : row.kind === "work" ? [rowShown(row, now), rowLive, showDetails, rowWorking ? [rowWorking.tool ?? "", rowWorking.intent ?? ""] : null]
    : isAgentRow(row) ? agentRowSignature(row, this.agentMessageView(this.unfoldedRelays, hold))
    : row.kind === "mark" ? row : rowShown(row, now));
   if (old?.dataset.signature === signature) return old;
   let capturedFocus: AskCardFocus | null = null;
   let skipControlRestore = false;
   if (row.kind === "entry" && row.entry.kind === "ask") {
    const prev = oldAskRow(row.entry.id, old);
    if (prev) capturedFocus = captureAskCardFocus(prev);
    const state = this.formStates.get(row.entry.id);
    skipControlRestore = state?.focusOther === "chat" || state?.focusOption?.surface === "chat";
   }
   const node = row.kind === "suggestion" || row.kind === "mark" ? this.renderSuggestionRow(row, true)
    : row.kind === "entry" && row.entry.kind === "ask" ? this.renderQuestion(row.entry, this.chat?.pending_ask) : this.renderRow(row, this.unfoldedRelays, live, undefined, rowWorking, old, hold);
   if (row.kind === "entry" && row.entry.kind === "ask") {
    captureAsk(row.entry.id, old, node);
    if (capturedFocus) askRestores.push({ askID: row.entry.id, node, captured: capturedFocus, skipControlRestore });
   }
   if (this.toolsToggle && (row.kind === "work" || (row.kind === "entry" && (row.entry.kind === "user" || row.entry.kind === "reply")))) {
    const paneId = this.view?.paneID ?? this.target.paneID;
    const hostId = this.target.machineID;
    const openFile = (file: ChatFile) => {
     if (this.disposed) return;
     setActiveChatFileToken(this.token);
     this.chatTools().openChatFile(file);
    };
    const resolveFile = (path: string) => this.tools?.findChatFile(path);
    linkChatFiles(node, (path, otherPath) => openFile(namedChatFile(path, otherPath, { paneId, hostId, viewToken: this.token, resolveFile })), this.view?.cwd);
    if (row.kind === "entry" && row.entry.kind === "reply") {
     const meta = { paneId, hostId, viewToken: this.token, namedAt: row.entry.ts_ms, resolveFile };
     if (old && old === this.inlinePages.activeContainer()) {
      const strip = ([...old.children] as HTMLElement[]).find(c => c.className?.split(/\s+/).includes("cf-card-list")) ?? null;
      while (old.firstChild && old.firstChild !== strip) old.firstChild.remove();
      while (node.firstChild) old.insertBefore(node.firstChild, strip);
      attachReplyFileCards(old, meta, openFile, undefined, this.inlinePages);
      this.messageTexts.set(old, row.entry.text ?? "");
      old.dataset.signature = signature;
      for (const [key, d] of disclosures(old, row.id)) d.open = opened.has(key);
      return old;
     }
     attachReplyFileCards(node, meta, openFile, undefined, this.inlinePages);
    }
   }
   node.dataset.id = row.id; node.dataset.signature = signature;
   // Whether the row keeps the reader's place (noteChatPlace), told by its kind and never its key
   // (#835 review): a message, a suggestion, its mark keep their key whatever loads above them; a
   // work group is keyed by its first thought or step, which an older page extending the run
   // replaces (so may the first message of an agents' row be, unless it is one note's); a day's mark
   // goes with the earliest prompt of its day, so it keeps none.
   if (row.kind !== "day") node.dataset.anchor = row.kind === "work" || row.kind === "job" || row.kind === "team" || isAgentRow(row) && row.kind !== "messages" ? "loose" : "stable";
   for (const [key, d] of disclosures(node, row.id)) d.open = opened.has(key);
   if (old && row.kind === "entry" && row.entry.kind === "reply") longer.push([old, node]);
   return node;
  });
  const arrived = arrivedRows(existingById, nodes);
  this.renderEarlier();
  nodes.unshift(this.earlier);
  const pending = this.chat?.pending_ask;
  // The card shows unless its transcript row is drawn: a row above the window is not on the page.
  if (pending && pendingCardShown(rows, start, pending.id)) {
   // Kept attached while unchanged, as entry rows are: a form's Other or text field keeps its
   // focus and caret across polls.
   const id = `pending-ask:${pending.id}`, signature = JSON.stringify(this.questionKey(pending.id));
   const old = existingById.get(id) ?? null;
   if (old?.dataset.signature === signature) nodes.push(old);
   else {
    const prev = oldAskRow(pending.id, old);
    const capturedFocus = prev ? captureAskCardFocus(prev) : null;
    const state = this.formStates.get(pending.id);
    const skipControlRestore = state?.focusOther === "chat" || state?.focusOption?.surface === "chat";
    const node = this.renderQuestion({ kind:"ask", id:pending.id, ts_ms:0, questions:pending.questions, form:pending.form }, pending);
    captureAsk(pending.id, old, node);
    if (capturedFocus) askRestores.push({ askID: pending.id, node, captured: capturedFocus, skipControlRestore });
    node.dataset.id = id; node.dataset.signature = signature; node.dataset.anchor = "stable";
    nodes.push(node);
   }
  }
  this.slash?.place(nodes, rows);
  for (const message of this.outgoing) nodes.push(this.renderOutgoing(message));
  // A bubble the open topic still shows (its sends draw with renderOutgoing too) stays.
  for (const [id, node] of this.outgoingNodes) if (!this.outgoing.some(message => message.id === id) && !node.isConnected) this.outgoingNodes.delete(id);
  this.signIn?.place(nodes, rows, (message, receipt) => this.renderOutgoing(message, receipt));
  const plan = currentPlan(this.chat, this.entries);
  const cards: HTMLElement[] = [];
  if (plan.length) cards.push(this.renderPlan(plan));
  const agents = this.chat?.subagents ?? [];
  const reviews = this.chat?.reviews ?? [];
  if (reviews.length) cards.push(this.renderReviews(reviews));
  const ciChecks = this.chat?.ci_checks ?? [];
  const ciSnap = this.coldCiSnapshot();
  const ciCard = this.renderCiChecks(ciChecks, this.chatStatus.board, this.opensAgentDetails(), "", ciSnap.checkingIds);
  if (ciCard) cards.push(ciCard);
  if (agents.length) cards.push(this.renderSubagents(agents));
  this.chatStatus.draw({ working: live, asking: !!pending, plan, agents, reviews, checks: ciChecks }, cards);
  this.syncColdCiDeadlineTimer(ciSnap.nextDeadlineAtMs);
  // What a live work group sent draws under it; the group is still the line that says what runs.
  const lastRow = rows.findLast(row => !isOwnSent(row));
  const hideWorking = shouldHideWorkingFooter({
   lastRow: lastRow?.kind === "work" ? lastRow : undefined,
   live,
   showDetails,
   workingIntent: this.chat?.working?.intent || "",
   hasTrailingRows: !!(pending && pendingCardShown(rows, start, pending.id)) || this.outgoing.length > 0,
  });
  this.workingHidden = hideWorking;
  const working = this.renderWorking(hideWorking, freeWorking);
  if (working) nodes.push(working);
  const recap = this.renderRecap();
  if (recap) nodes.push(recap);
  const model = this.renderModel();
  if (model) nodes.push(model);
  const fromSkeleton = [...this.transcript.children].some(n => n.classList.contains("sk-region"));
  // Keep unchanged rows attached: detaching them on each poll loses keyboard focus.
  placeRows(this.transcript, nodes, this.inlinePages.activeContainer());
  this.inlinePages.pruneDisconnected();
  let latestReply: HTMLElement | null = null;
  for (const node of nodes) {
   if (node.classList.contains("chat-message") && node.classList.contains("reply")) {
    node.classList.remove("is-latest-reply");
    latestReply = node;
   }
  }
  if (latestReply) latestReply.classList.add("is-latest-reply");
  this.drawnRowsById.clear();
  for (const node of nodes) {
   if (node.dataset.id) this.drawnRowsById.set(node.dataset.id, node);
  }
  for (const restore of askRestores) {
   restoreAskCardFocus(restore.node, restore.captured, {
    askID: restore.askID,
    surface: "chat",
    sending: this.answering,
    hasProblem: this.answerProblem?.askID === restore.askID,
    recovery: this.askRecovery,
    skipControlRestore: restore.skipControlRestore,
   });
  }
  if (fromSkeleton && motionMode() !== "still") {
   this.transcript.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
  }
  for (const step of askSteps) {
   const dir = step.state.stepDir;
   if (!this.questionSheet) step.state.stepDir = 0;
   animateAskFormStep(step.card, step.prevHeight, dir);
  }
  enterRows(arrived);
  // Find marks its hits in the text as it stands.
  if (!this.findOpen) for (const [old, now] of longer) enterAddedText(old, now);
  this.drawnReplies = drawnReplies;
  if (notify && drewReply) this.shownChanged();
  this.fitPromptBubbles();
  if (!viewer.guest && drawn.some(row => row.kind === "entry" && isMcpGuestEntry(row.entry))) mcpAppNames.ensureLoaded();
  // Rows above the reader's place that this draw grew or shrank (an earlier reply streamed, a
  // window revealed or paged above) leave it where it was (keepChatPlace).
  this.watchChatRows();
  if (!options?.skipKeepPlace) this.keepChatPlace();
  if (follow) this.followChat(existingById.size > 0);
  if (this.findOpen && this.mode === "chat") { const index = this.findIndex; this.updateFind(true, index, false); }
  if (!options?.skipKeepPlace) this.noteChatPlace();
  this.refreshQuestion?.();
 }
 /** What a question card shows depends on, in the Inbox and in the question sheet alike; each
  *  adds what its own card shows around it. Redraw a card only when one of these changes. */
 private questionKey(id: string): unknown[] {
  // A form's state appears on its first draw at version 0: count none as 0 too, or the first
  // unchanged poll would redraw the card and take the focus from a field being typed in. The
  // session keys the card with the question (#572): a new session's same question and payload
  // gets a card of its own, never the old one's field and handlers on state the reset dropped.
  return [this.chat?.session_id, id, this.chat?.pending_ask, this.answering, this.answerProblem, this.legacyRetrying?.askID === id ? this.legacyRetrying : null, this.localAnswers.get(id), this.answersRefused, this.formStates.get(id)?.version ?? 0, this.localFormAnswers.get(id), this.localDismissed.has(id), this.view?.askForm];
 }
 /** Whether the chat represents a live session (not paused, failed, or definitively stopped). */
 private chatLive(): boolean {
  return !this.guestPaused && !this.chatFailed && this.shownStatus[0] !== "stopped";
 }
 /** Whether the last draw left the working row out, since the live work row above shows the same. */
 private workingHidden = false;
 /** Whether the agent is actively working on a turn (board status or transcript working turn). */
 private agentWorking(): boolean {
  return this.chatLive() && (this.shownStatus[0] === "working" || !!this.chat?.working);
 }
 /** ChatView.sessionFooter's ChatWorkingDots (ChatWorkingDots.swift): while the agent works —
  * its board status, or the transcript's working turn unless the pane is definitively stopped. */
 private renderWorking(suppress: boolean, freeWorking: TranscriptWorking | null): HTMLElement | null {
  if (suppress) return null;
  const intent = chatShowDetails()
   ? (this.chat?.working?.intent || "")
   : (freeWorking ? liveStepLabel(freeWorking.tool, false, freeWorking.intent) : "");
  return this.tail.working(this.agentWorking(), intent);
 }
 /** ChatView.outgoingBubble: a prompt sent from here, at the tail until the transcript shows it,
  *  with its receipt under it. It enters once (motion spec §1.3: from opacity 0, 14 px down and
  *  96 % scale, anchored bottom-trailing); a later receipt cross-fades in 150 ms (§1.5). */
 private renderOutgoing(message: Outgoing, receipt = outgoingReceipt(message.state)): HTMLElement {
  const mode = motionMode();
  let node = this.outgoingNodes.get(message.id);
  if (node) {
   const line = node.querySelector<HTMLElement>(".chat-send-receipt")!;
   if (line.textContent !== receipt) {
    line.textContent = receipt;
    if (mode !== "still") line.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.receipt.duration });
   }
   return node;
  }
  node = el("article", "chat-message user chat-outgoing");
  if (message.text) {
   const comment = parseCommentPrompt(message.text);
   if (comment) {
    node.append(renderCommentBubble(comment));
   } else {
    const bubble = el("div", "chat-user-text");
    bubble.append(el("span", "chat-user-content", message.text)); node.append(bubble);
    this.promptLayoutDirty = true;
   }
  }
  // Its files, rendered as the 7B strip (pending until their Gram ids land in the transcript).
  if (message.files.length) node.append(this.renderSentAttachments(message.files.map(file => ({ ...file, messageID: "" }))));
  const line = el("span", "chat-send-receipt", receipt);
  line.setAttribute("role", "status");
  node.append(line);
  if (mode === "full") {
   node.animate([
    { opacity: 0, transform: "translateY(14px) scale(0.96)" },
    { opacity: 1, transform: "none" },
   ], { duration: SPEC.bubble.duration, easing: SPEC.bubble.ease });
  } else if (mode === "reduced") {
   node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration });
  }
  this.outgoingNodes.set(message.id, node);
  return node;
 }
 /** ChatView.recapDivider: omp's recap of its last finished turn, above the model line, once the
  *  agent is done (no working turn, not working on the board) and no send of ours is still
  *  waiting to show. */
 private renderRecap(): HTMLElement | null {
  return this.tail.recap(this.chat?.recap, !this.chat?.working && this.shownStatus[0] !== "working" && !this.outgoing.length && !this.signIn?.waiting);
 }
 /** ChatView.sessionFooter's model line, under the conversation. */
 private renderModel(): HTMLElement | null { return this.tail.model(this.chat?.model, this.view?.harness); }
 private fitPromptBubbles() {
  const first = this.transcript.querySelector<HTMLElement>(".chat-message.user");
  const width = first?.getBoundingClientRect().width ?? 0;
  if (!width || (!this.promptLayoutDirty && width === this.promptLayoutWidth)) return;
  this.promptLayoutWidth = width; this.promptLayoutDirty = false;
  const bubbles = [...this.transcript.querySelectorAll<HTMLElement>(".chat-user-text:not(.chat-comment-bubble)")];
  for (const bubble of bubbles) {
   bubble.style.width = "";
   (bubble.firstElementChild as HTMLElement).style.width = "";
  }
  // Swift lays Text out at the proposed width, then sizes its background to the
  // resulting lines. Keep that proposal: narrowing Text again changes its wrap.
  const range = document.createRange();
  const measured = bubbles.map(bubble => {
   const content = bubble.firstElementChild as HTMLElement;
   const style = getComputedStyle(bubble), bounds = bubble.getBoundingClientRect();
   const left = parseFloat(style.paddingLeft), padding = left + parseFloat(style.paddingRight);
   // A message that enters is drawn smaller than it is laid out (renderOutgoing).
   const laidOut = parseFloat(style.width) || bounds.width, scale = bounds.width / laidOut || 1;
   range.selectNodeContents(content);
   let ink = 0;
   for (const line of range.getClientRects()) ink = Math.max(ink, (line.right - bounds.left) / scale - left);
   return { bubble, content, proposal: Math.max(0, laidOut - padding),
    fitted: Math.min(laidOut, Math.ceil((ink + padding) * devicePixelRatio) / devicePixelRatio),
    padding };
  });
  for (const { bubble, content, proposal, fitted, padding } of measured) {
   content.style.width = `${Math.min(proposal, Math.max(0, fitted - padding))}px`; bubble.style.width = `${fitted}px`;
  }
 }
 renderPlan(items: PlanItem[], container: HTMLElement = this.chatStatus.board, session = this.chat?.session_id): HTMLElement {
  return renderPlanTopics(items, session ?? "", container.querySelector<HTMLElement>(".chat-plan"));
 }
 /** ChatView.subagentsCard: omp's `task` subagents, each running one with what it does now and
  *  for how long, the finished ones folded into one line. An owner's row with a transcript opens
  *  that conversation read-only; a guest's rows do not open (herdr refuses them), nor a topic's
  *  (opens false: herdr reads a subagent beside the Inbox's session only). The card stays attached
  *  in its container while its subagents are unchanged, so a poll keeps a focused row focused. */
 renderSubagents(agents: TranscriptSubagent[], container: HTMLElement = this.chatStatus.board, opens = this.opensAgentDetails()): HTMLElement {
  if (agents.some(agent => agent.status === "running")) this.subagentTick ??= window.setInterval(() => this.tickSubagents(), 1000);
  const signature = JSON.stringify([agents, opens]);
  const previous = container.querySelector<HTMLElement>(".chat-subagents");
  if (previous?.dataset.signature === signature) return previous;
  const card = el("section", "chat-subagents chat-message");
  card.dataset.signature = signature;
  const running = agents.filter(agent => agent.status === "running");
  const finished = agents.filter(agent => agent.status !== "running");
  const summary = subagentsSummary(agents);
  const heading = (name: string, words: string, open: boolean, className: string, label: string, hint: string, toggle: () => void) => {
   // draw() replaces the heading; focus moves to its replacement, so a keyboard user can toggle back (#132).
   const control = button("", () => {
    const from = card.getBoundingClientRect().height, focused = document.activeElement === control;
    toggle(); draw(); animateHeight(card, from, "quick");
    if (focused) card.querySelector<HTMLElement>(`[data-disclosure="${className}"]`)?.focus({ preventScroll: true });
   });
   control.className = className; control.dataset.disclosure = className;
   control.setAttribute("aria-expanded", String(open)); control.setAttribute("aria-label", label); control.title = hint;
   const chevron = el("span", "chat-plan-chevron"); chevron.setAttribute("aria-hidden", "true");
   void symbol(open ? "chevron.down" : "chevron.right", 10, "bold").then(icon => chevron.append(icon));
   const text = el("span"); text.append(...headingWords(name, words));
   control.append(chevron, text);
   return control;
  };
  const formatSubagentDetail = (node: HTMLElement, text: string, hasElapsed: boolean) => {
   if (!hasElapsed || !text) { node.textContent = text; return; }
   const sep = text.lastIndexOf(" · ");
   if (sep >= 0) {
    node.replaceChildren(document.createTextNode(text.slice(0, sep + 3)), el("span", "chat-subagent-elapsed", text.slice(sep + 3)));
   } else {
    node.replaceChildren(el("span", "chat-subagent-elapsed", text));
   }
  };
  const row = (agent: TranscriptSubagent) => {
   const words = subagentRow(agent, Date.now()), opensRow = opens && agent.has_transcript;
   const item = opensRow ? button("", () => this.openSubagent(agent.id)) : el("div");
   item.className = "chat-subagent-row"; item.dataset.mark = words.mark;
   item.setAttribute("aria-label", words.spoken);
   if (opensRow) item.title = "Opens its conversation"; else item.setAttribute("role", "group");
   const mark = el("span", "chat-subagent-mark", { running: "", completed: "✓", failed: "✗", unknown: "?" }[words.mark]);
   mark.setAttribute("aria-hidden", "true");
   if (words.mark === "running") {
    const spin = el("span", "activity-spinner"); spin.setAttribute("aria-hidden", "true");
    mark.append(spin);
   }
   const title = el("span", "chat-subagent-title");
   title.append(el("strong", "", words.title), el("span", "", words.label));
   const detail = el("span", "chat-subagent-detail");
   const hasElapsed = words.mark === "running" && (agent.started_ms ?? 0) > 0;
   formatSubagentDetail(detail, words.detail, hasElapsed);
   if (words.mark === "running") { detail.dataset.started = String(agent.started_ms ?? 0); detail.dataset.intent = agent.last_intent ?? ""; }
   const lines = el("span", "chat-subagent-lines"); lines.append(title, detail);
   item.append(mark, lines);
   if (opensRow) {
    const chevron = el("span", "chat-subagent-chevron"); chevron.setAttribute("aria-hidden", "true");
    void symbol("chevron.right", 10, "bold").then(icon => chevron.append(icon));
    item.append(chevron);
   }
   return item;
  };
  const draw = () => {
   const open = !this.subagentsClosed, showsFinished = this.subagentsFinishedShown;
   card.replaceChildren(heading("Helpers", summary, open, "chat-plan-heading", `Helpers, ${summary}`,
    open ? "Hides the helpers" : "Shows the helpers", () => { this.subagentsClosed = !this.subagentsClosed; }));
   if (!open) return;
   card.append(...running.map(row));
   if (!finished.length) return;
   card.append(heading("", `${finished.length} finished`, showsFinished, "chat-plan-heading chat-subagents-finished", `${finished.length} finished`,
    showsFinished ? "Hides the finished helpers" : "Shows the finished helpers", () => { this.subagentsFinishedShown = !this.subagentsFinishedShown; }));
   if (showsFinished) card.append(...finished.map(row));
  };
  draw(); return card;
 }
 /** ChatView.reviewsCard: gitmoot reviews the agent requested (`gitmoot review request`), like
  *  the Subagents card: each pending one with where it runs and how long it has been pending, the
  *  finished ones folded into one line. A row with a transcript opens that review's conversation
  *  read-only, in the Inbox or in the topic (`topic`) it was requested from, for the owner (on
  *  the desktop or an owner link, opensOwnerDetails); a share's rows do not open. */
 renderReviews(reviews: TranscriptReview[], container: HTMLElement = this.chatStatus.board, opens = this.opensAgentDetails(), topic = ""): HTMLElement {
  if (reviews.some(review => !reviewIsFinished(review))) this.reviewTick ??= window.setInterval(() => this.tickReviews(), 1000);
  const signature = JSON.stringify([reviews, opens, topic]);
  const previous = container.querySelector<HTMLElement>(".chat-reviews");
  if (previous?.dataset.signature === signature) return previous;
  const card = el("section", "chat-reviews chat-message");
  card.dataset.signature = signature;
  const pending = reviews.filter(review => !reviewIsFinished(review));
  const finished = reviews.filter(reviewIsFinished);
  const summary = reviewsSummary(reviews);
  const heading = (name: string, words: string, open: boolean, className: string, label: string, hint: string, toggle: () => void) => {
   const control = button("", () => {
    const from = card.getBoundingClientRect().height, focused = document.activeElement === control;
    toggle(); draw(); animateHeight(card, from, "quick");
    if (focused) card.querySelector<HTMLElement>(`[data-disclosure="${className}"]`)?.focus({ preventScroll: true });
   });
   control.className = className; control.dataset.disclosure = className;
   control.setAttribute("aria-expanded", String(open)); control.setAttribute("aria-label", label); control.title = hint;
   const chevron = el("span", "chat-plan-chevron"); chevron.setAttribute("aria-hidden", "true");
   void symbol(open ? "chevron.down" : "chevron.right", 10, "bold").then(icon => chevron.append(icon));
   const text = el("span"); text.append(...headingWords(name, words));
   control.append(chevron, text);
   return control;
  };
  const row = (review: TranscriptReview) => {
   const words = reviewRow(review, Date.now()), opensRow = opens && review.has_transcript;
   const item = opensRow ? button("", () => this.openReview(review, topic)) : el("div");
   item.className = "chat-review-row"; item.dataset.dot = words.dot; item.dataset.status = words.status;
   item.dataset.runId = review.run_id;
   item.setAttribute("aria-label", words.spoken);
   if (opensRow) item.title = "Opens its conversation"; else item.setAttribute("role", "group");
   const dot = el("span", "chat-review-dot"); dot.dataset.dot = words.dot; dot.setAttribute("aria-hidden", "true");
   const title = el("span", "chat-review-title", words.title);
   const place = el("span", "chat-review-place");
   if (words.reviewer) place.append(document.createTextNode(`${words.reviewer} · `));
   place.append(document.createTextNode(words.placePrefix));
   if (words.machine) place.append(document.createTextNode(" · "), el("span", "chat-review-machine", words.machine));
   const lines = el("span", "chat-review-lines"); lines.append(title, place);
   const outcome = el("span", "chat-review-outcome", words.outcome);
   if (words.hasElapsed) outcome.classList.add("chat-review-elapsed");
   if (words.pending) { outcome.dataset.requested = String(review.requested_ms ?? 0); outcome.dataset.status = words.status; }
   // The verdict and the chevron wrap together, never the chevron alone on a line of its own.
   const end = el("span", "chat-review-end"); end.append(outcome);
   item.append(dot, lines, end);
   if (opensRow) {
    const chevron = el("span", "chat-subagent-chevron"); chevron.setAttribute("aria-hidden", "true");
    void symbol("chevron.right", 10, "bold").then(icon => chevron.append(icon));
    end.append(chevron);
   }
   return item;
  };
  const draw = () => {
   const open = !this.reviewsClosed, showsFinished = this.reviewsFinishedShown;
   card.replaceChildren(heading("Reviews", summary, open, "chat-plan-heading", `Reviews, ${summary}`,
    open ? "Hides the reviews" : "Shows the reviews", () => { this.reviewsClosed = !this.reviewsClosed; }));
   if (!open) return;
   card.append(...pending.map(row));
   if (!finished.length) return;
   card.append(heading("", `${finished.length} finished`, showsFinished, "chat-plan-heading chat-subagents-finished", `${finished.length} finished`,
    showsFinished ? "Hides the finished reviews" : "Shows the finished reviews", () => { this.reviewsFinishedShown = !this.reviewsFinishedShown; }));
   if (showsFinished) card.append(...finished.map(row));
  };
  draw(); return card;
 }
 /** Pending reviews' elapsed times, in the chat and in an open topic's. */
 private tickReviews() {
  const now = Date.now();
  for (const outcome of this.body.querySelectorAll<HTMLElement>(".chat-review-outcome[data-requested]")) {
   const requested = Number(outcome.dataset.requested);
   const words = reviewRow({ run_id: "", status: outcome.dataset.status, requested_ms: requested, has_transcript: false }, now);
   outcome.textContent = words.outcome;
   outcome.classList.toggle("chat-review-elapsed", words.hasElapsed);
  }
 }
 /** Updates an open CI detail sheet from the latest transcript poll for its topic ("" for Inbox). */
 private syncCiSheet(topic: string, checks: readonly TranscriptCiCheck[], checkingIds: ReadonlySet<string>) {
  if (this.ciSheet && this.ciSheet.topic === topic) this.ciSheet.update(checks, checkingIds);
 }
 /** Starts or stops the 1-second CI elapsed-time ticker so it runs only while live labels exist. */
 private syncCiCheckTick() {
  const needsTick = this.ciCheckLiveCards.size > 0 || !!this.ciSheet?.hasLiveJob;
  if (needsTick) {
   this.ciCheckTick ??= window.setInterval(() => this.tickCiChecks(), 1000);
  } else if (this.ciCheckTick !== undefined) {
   window.clearInterval(this.ciCheckTick);
   this.ciCheckTick = undefined;
  }
 }
 private syncCiCardTick(targetCard: HTMLElement, topic: string) {
  let hasLive = false;
  for (const outcome of targetCard.querySelectorAll<HTMLElement>(".chat-ci-outcome[data-started]")) {
   if (Number(outcome.dataset.started) > 0) { hasLive = true; break; }
  }
  if (hasLive) this.ciCheckLiveCards.add(topic);
  else this.ciCheckLiveCards.delete(topic);
  this.syncCiCheckTick();
 }
 private ciCardSignature(checks: readonly TranscriptCiCheck[], opens: boolean, topic: string, checking: ReadonlySet<string>): string {
  return JSON.stringify([checks, opens, topic, checks.map(c => checking.has(c.id))]);
 }
 private buildCiCardEntries(checks: readonly TranscriptCiCheck[], checking: ReadonlySet<string>) {
  const seenKeys = new Map<string, number>();
  const entries = new Map<string, { check: TranscriptCiCheck; isChecking: boolean }>();
  for (const check of checks) {
   const occ = seenKeys.get(check.id) ?? 0;
   seenKeys.set(check.id, occ + 1);
   const rowKey = occ === 0 ? check.id : `${check.id}\0${occ}`;
   entries.set(rowKey, { check, isChecking: checking.has(check.id) });
  }
  return entries;
 }
 /** Presentation-only patch for an already-mounted CI checks card and any open CI detail sheet.
  *  Never constructs or returns a new card; callers use `renderCiChecks` when mounting/drawing. */
 patchMountedCiChecks(checks: readonly TranscriptCiCheck[], container: HTMLElement = this.chatStatus.board, topic = "", checkingIds: readonly string[] = []): void {
  const checking = new Set(checkingIds);
  this.syncCiSheet(topic, checks, checking);
  if (!checks.length) {
   this.ciCheckLiveCards.delete(topic);
   this.syncCiCheckTick();
   return;
  }
  const previous = container.querySelector<HTMLElement>(".chat-ci");
  const existing = previous ? this.ciCards.get(previous) : undefined;
  if (!existing || existing.topic !== topic) return;
  const signature = this.ciCardSignature(checks, existing.opens, topic, checking);
  if (existing.lastSig === signature) {
   this.syncCiCardTick(existing.card, topic);
   return;
  }
  existing.lastSig = signature;
  existing.summary = ciChecksSummary(checks, checking);
  existing.entries = this.buildCiCardEntries(checks, checking);
  for (const key of existing.rows.keys()) {
   if (!existing.entries.has(key)) existing.rows.delete(key);
  }
  existing.draw();
 }
 /** ChatView.ciChecksCard: GitHub PR checks and workflow runs referenced by the agent's tool calls
  *  (herdr #748). Neutral card matching .chat-reviews: active runs on top, completed runs folded
  *  into a disclosure row below; clicking an owner row opens the CI checks detail sheet. Patches
  *  the mounted card and row buttons in place across status and provisional-checking transitions so
  *  keyboard focus on a CI row is never dropped. */
 renderCiChecks(checks: TranscriptCiCheck[], container: HTMLElement = this.chatStatus.board, opens = this.opensAgentDetails(), topic = "", checkingIds: readonly string[] = []): HTMLElement | null {
  const previous = container.querySelector<HTMLElement>(".chat-ci");
  const existing = previous ? this.ciCards.get(previous) : undefined;
  if (checks.length && existing && existing.opens === opens && existing.topic === topic) {
   this.patchMountedCiChecks(checks, container, topic, checkingIds);
   return existing.card;
  }
  const checking = new Set(checkingIds);
  this.syncCiSheet(topic, checks, checking);
  if (!checks.length) {
   this.ciCheckLiveCards.delete(topic);
   this.syncCiCheckTick();
   return null;
  }
  const signature = this.ciCardSignature(checks, opens, topic, checking);
  const summary = ciChecksSummary(checks, checking);
  const entries = this.buildCiCardEntries(checks, checking);
  const card = el("section", "chat-ci chat-message");
  type HeadingCtrl = { btn: HTMLButtonElement; chevron: HTMLElement; label: HTMLElement; open: boolean | null; chevronGen: number };
  type RowCtrl = { el: HTMLElement; dot: HTMLElement; title: HTMLElement; sub: HTMLElement; outcome: HTMLElement };
  const makeHeading = (className: string, toggle: () => void): HeadingCtrl => {
   const chevron = el("span", "chat-plan-chevron"); chevron.setAttribute("aria-hidden", "true");
   const label = el("span", "");
   const btn = button("", () => {
    const from = ctrl.card.getBoundingClientRect().height;
    toggle();
    ctrl.draw();
    animateHeight(ctrl.card, from, "quick");
   });
   btn.className = className; btn.dataset.disclosure = className;
   btn.append(chevron, label);
   return { btn, chevron, label, open: null, chevronGen: 0 };
  };
  const patchHeading = (h: HeadingCtrl, name: string, summary: string, open: boolean, ariaLabel: string, hint: string) => {
   h.btn.setAttribute("aria-expanded", String(open));
   h.btn.setAttribute("aria-label", ariaLabel);
   h.btn.title = hint;
   if (h.label.textContent !== (name ? `${name} ${summary}` : summary)) h.label.replaceChildren(...headingWords(name, summary));
   if (h.open !== open) {
    h.open = open;
    const gen = ++h.chevronGen;
    void symbol(open ? "chevron.down" : "chevron.right", 10, "bold").then(icon => {
     if (h.chevronGen === gen) h.chevron.replaceChildren(icon);
    });
   }
  };
  const patchRow = (rowCtrl: RowCtrl, check: TranscriptCiCheck, isChecking: boolean) => {
   const words = ciCheckRow(check, Date.now(), { isChecking });
   rowCtrl.el.dataset.dot = words.dot;
   rowCtrl.el.dataset.status = words.status;
   rowCtrl.el.dataset.checkId = check.id;
   rowCtrl.el.setAttribute("aria-label", words.spoken);
   rowCtrl.dot.dataset.dot = words.dot;
   if (rowCtrl.title.textContent !== words.title) rowCtrl.title.textContent = words.title;
   if (rowCtrl.sub.textContent !== words.subtitle) rowCtrl.sub.textContent = words.subtitle;
   if (rowCtrl.outcome.textContent !== words.outcome) rowCtrl.outcome.textContent = words.outcome;
   rowCtrl.outcome.className = words.hasElapsed ? "chat-ci-outcome chat-ci-elapsed" : "chat-ci-outcome";
   if ((words.status === "running" || words.status === "queued") && words.startedMs > 0) {
    rowCtrl.outcome.dataset.started = String(words.startedMs);
    rowCtrl.outcome.dataset.fallback = words.status;
   } else {
    delete rowCtrl.outcome.dataset.started;
    delete rowCtrl.outcome.dataset.fallback;
   }
  };
  const getOrCreateRow = (rowKey: string, entry: { check: TranscriptCiCheck; isChecking: boolean }): HTMLElement => {
   let rowCtrl = ctrl.rows.get(rowKey);
   if (!rowCtrl) {
    const item = opens ? button("", () => {
     const latest = ctrl.entries.get(rowKey);
     if (latest) this.openCiCheck(latest.check, topic, item, latest.isChecking);
    }) : el("div");
    item.className = "chat-ci-row";
    if (opens) item.title = "Shows individual checks"; else item.setAttribute("role", "group");
    const dot = el("span", "chat-ci-dot"); dot.setAttribute("aria-hidden", "true");
    const title = el("span", "chat-ci-title");
    const sub = el("span", "chat-ci-summary");
    const lines = el("span", "chat-ci-lines"); lines.append(title, sub);
    const lead = el("span", "chat-ci-lead"); lead.append(dot, lines);
    const outcome = el("span", "chat-ci-outcome");
    const end = el("span", "chat-ci-end"); end.append(outcome);
    item.append(lead, end);
    if (opens) {
     const chevron = el("span", "chat-subagent-chevron"); chevron.setAttribute("aria-hidden", "true");
     void symbol("chevron.right", 10, "bold").then(icon => chevron.append(icon));
     end.append(chevron);
    }
    rowCtrl = { el: item, dot, title, sub, outcome };
    ctrl.rows.set(rowKey, rowCtrl);
   }
   patchRow(rowCtrl, entry.check, entry.isChecking);
   return rowCtrl.el;
  };
  const ctrl = {
   card,
   opens,
   topic,
   lastSig: signature,
   summary,
   entries,
   mainHeading: makeHeading("chat-plan-heading", () => {
    if (this.ciChecksClosedTopics.has(topic)) this.ciChecksClosedTopics.delete(topic);
    else this.ciChecksClosedTopics.add(topic);
   }),
   finishedHeading: null as HeadingCtrl | null,
   rows: new Map<string, RowCtrl>(),
   draw: () => {
    const open = !this.ciChecksClosedTopics.has(topic), showsFinished = this.ciChecksFinishedShownTopics.has(topic);
    patchHeading(ctrl.mainHeading, "Checks", ctrl.summary, open, `Checks, ${ctrl.summary}`,
     open ? "Hides the CI checks" : "Shows the CI checks");
    const children: HTMLElement[] = [ctrl.mainHeading.btn];
    if (open) {
     const finished: [string, { check: TranscriptCiCheck; isChecking: boolean }][] = [];
     for (const [rowKey, entry] of ctrl.entries) {
      if (ciCheckIsFinished(entry.check)) finished.push([rowKey, entry]);
      else children.push(getOrCreateRow(rowKey, entry));
     }
     if (finished.length) {
      ctrl.finishedHeading ??= makeHeading("chat-plan-heading chat-subagents-finished", () => {
       if (this.ciChecksFinishedShownTopics.has(topic)) this.ciChecksFinishedShownTopics.delete(topic);
       else this.ciChecksFinishedShownTopics.add(topic);
      });
      patchHeading(ctrl.finishedHeading, "", `${finished.length} completed`, showsFinished,
       `${finished.length} completed`, showsFinished ? "Hides the completed CI checks" : "Shows the completed CI checks");
      children.push(ctrl.finishedHeading.btn);
      if (showsFinished) {
       for (const [rowKey, entry] of finished) children.push(getOrCreateRow(rowKey, entry));
      }
     }
    }
    let focusedChild: HTMLElement | null = null;
    if (document.activeElement instanceof HTMLElement && card.contains(document.activeElement)) {
     let cur: HTMLElement | null = document.activeElement;
     while (cur && cur.parentElement !== card) cur = cur.parentElement;
     focusedChild = cur;
    }
    const pinned = focusedChild && children.includes(focusedChild) ? focusedChild : null;
    placeRows(card, children, pinned);
    if (focusedChild && !pinned) {
     if (ctrl.finishedHeading && children.includes(ctrl.finishedHeading.btn)) ctrl.finishedHeading.btn.focus({ preventScroll: true });
     else ctrl.mainHeading.btn.focus({ preventScroll: true });
    }
    this.syncCiCardTick(card, topic);
   },
  };
  this.ciCards.set(card, ctrl);
  ctrl.draw();
  return card;
 }
 /** Active CI checks' elapsed times, in the chat, open topics, and any open CI detail sheet. */
 private tickCiChecks() {
  const now = Date.now();
  let liveCount = 0;
  for (const outcome of this.body.querySelectorAll<HTMLElement>(".chat-ci-outcome[data-started]")) {
   const started = Number(outcome.dataset.started);
   if (!(started > 0)) continue;
   liveCount++;
   const hasElapsed = now > started;
   outcome.textContent = hasElapsed ? chatDuration(now - started) : (outcome.dataset.fallback || "");
   outcome.classList.toggle("chat-ci-elapsed", hasElapsed);
  }
  if (this.ciSheet?.hasLiveJob) {
   for (const dur of this.ciSheet.dialog.querySelectorAll<HTMLElement>(".ci-job-duration[data-started]")) {
    const started = Number(dur.dataset.started);
    if (!(started > 0)) continue;
    liveCount++;
    if (now > started) dur.textContent = chatDuration(now - started);
   }
  }
  if (liveCount === 0) {
   this.ciCheckLiveCards.clear();
   if (this.ciSheet) this.ciSheet.hasLiveJob = false;
   this.syncCiCheckTick();
  }
 }
 /** Opens a read-only detail sheet for one CI check summary, listing every individual job with
  *  safe https://github.com/... links. Live transcript polls update the sheet in place without
  *  stealing scroll position or keyboard focus. Owner only (opensOwnerDetails). */
 openCiCheck(initial: TranscriptCiCheck, topic = "", trigger?: HTMLElement | null, initialChecking = false) {
  if (!this.opensAgentDetails()) return;
  this.subagentSheet?.close();
  this.ciSheet?.dialog.close();
  const dialog = el("dialog", "subagent-sheet ci-sheet");
  const header = el("header");
  const headerTitle = el("strong", "", ciCheckSheetTitle(initial));
  const doneBtn = button("Done", () => dialog.close());
  header.append(headerTitle, doneBtn);
  const body = el("div", "ci-sheet-body");
  const meta = el("div", "ci-sheet-meta");
  const metaSummary = el("div", "ci-sheet-summary");
  const metaDotEl = el("span", "chat-ci-dot"); metaDotEl.setAttribute("aria-hidden", "true");
  const metaSummaryText = el("span", "ci-sheet-summary-text");
  metaSummary.append(metaDotEl, metaSummaryText);
  const metaContext = el("p", "ci-sheet-context"); metaContext.hidden = true;
  let metaLinkEl: HTMLAnchorElement | null = null;
  let metaLinkUrl: string | null = null;
  meta.append(metaSummary, metaContext);
  const notice = el("p", "ci-sheet-notice"); notice.hidden = true;
  // Why the last pressed link did not open, until a link is pressed again.
  const linkNotice = el("p", "ci-sheet-notice"); linkNotice.hidden = true;
  const draw = (at: HTMLElement, text: string) => { at.textContent = text; at.hidden = !text; };
  const openLink = linkOpener(problem => {
   draw(linkNotice, problem);
   if (problem) linkNotice.scrollIntoView({ block: "nearest" });
  });
  const jobsList = el("section", "ci-sheet-jobs");
  body.append(meta, notice, linkNotice, jobsList);
  dialog.append(header, body);
  let lastSnapshot: TranscriptCiCheck = initial;
  let lastSig = "";
  let lastMetaSig = "";
  let lastHasLiveJob = false;
  const makeLink = (cls: string, url: string) => {
   const link = el("a", cls) as HTMLAnchorElement;
   link.href = url;
   link.setAttribute("href", url);
   link.target = "_blank";
   link.rel = "noopener noreferrer";
   link.onclick = (event) => {
    event.preventDefault();
    const targetUrl = link.getAttribute("href");
    if (targetUrl) openLink(targetUrl);
   };
   return link;
  };
  const populateJobRow = (rowEl: HTMLElement, key: string, nameKey: string, jobSig: string, info: ReturnType<typeof ciJobRow>) => {
   rowEl.dataset.jobKey = key;
   rowEl.dataset.jobNameKey = nameKey;
   rowEl.dataset.jobSig = jobSig;
   rowEl.dataset.dot = info.dot;
   rowEl.dataset.status = info.status;
   rowEl.setAttribute("aria-label", info.spoken);
   if (info.url) {
    rowEl.title = "Opens check on GitHub";
    rowEl.removeAttribute("role");
   } else {
    rowEl.title = "";
    rowEl.setAttribute("role", "group");
   }
   const dot = el("span", "chat-ci-dot"); dot.dataset.dot = info.dot; dot.setAttribute("aria-hidden", "true");
   const lines = el("span", "ci-job-lines");
   lines.append(el("span", "ci-job-name", info.name));
   if (info.detail) lines.append(el("span", "ci-job-detail", info.detail));
   const lead = el("span", "ci-job-lead"); lead.append(dot, lines);
   const end = el("span", "ci-job-end");
   end.append(el("span", "ci-job-status", info.statusText));
   if (info.duration) {
    const dur = el("span", "ci-job-duration", info.duration);
    if (info.live) dur.dataset.started = String(info.startedMs);
    end.append(dur);
   } else if (info.live) {
    const dur = el("span", "ci-job-duration");
    dur.dataset.started = String(info.startedMs);
    end.append(dur);
   }
   if (info.url) {
    const ext = el("span", "ci-job-ext", "↗"); ext.setAttribute("aria-hidden", "true");
    end.append(ext);
   }
   rowEl.replaceChildren(lead, end);
  };
  const renderSnapshot = (check: TranscriptCiCheck, omitted = false, isChecking = false) => {
   if (!omitted) lastSnapshot = check;
   const view = describeCiCheck(check, { isChecking, omitted });
   draw(notice, view.sheetNotice ?? "");
   const sig = JSON.stringify([check, omitted, view.checking]);
   if (sig === lastSig) {
    sheet.hasLiveJob = lastHasLiveJob;
    this.syncCiCheckTick();
    return;
   }
   lastSig = sig;
   const savedScroll = body.scrollTop;
   const now = Date.now();
   const stale = view.stale;
   const metaSummaryLabel = view.sheetStatusLabel;
   const metaDot = view.dot;
   headerTitle.textContent = ciCheckSheetTitle(check);
   const safeCheckUrl = view.url;
   const metaSig = JSON.stringify([metaDot, view.title, metaSummaryLabel, view.outcomeLabel, check.title ?? null, check.branch ?? null, check.head_sha ?? null, check.pr_state ?? null, safeCheckUrl]);
   if (metaSig !== lastMetaSig) {
    lastMetaSig = metaSig;
    metaDotEl.dataset.dot = metaDot;
    metaSummaryText.textContent = metaSummaryLabel;
    const details = [
     check.title?.trim() || null,
     check.branch?.trim() || null,
     check.head_sha ? check.head_sha.slice(0, 7) : null,
     check.pr_state?.trim() || null,
    ].filter((part): part is string => !!part);
    metaContext.textContent = details.join(" · ");
    metaContext.hidden = details.length === 0;
    if (safeCheckUrl) {
     if (!metaLinkEl) {
      metaLinkEl = makeLink("ci-sheet-link", safeCheckUrl);
      metaLinkEl.textContent = "Open on GitHub ↗";
      meta.append(metaLinkEl);
      metaLinkUrl = safeCheckUrl;
     } else if (metaLinkUrl !== safeCheckUrl) {
      metaLinkEl.href = safeCheckUrl;
      metaLinkEl.setAttribute("href", safeCheckUrl);
      metaLinkUrl = safeCheckUrl;
     }
    } else if (metaLinkEl) {
     const linkFocused = document.activeElement === metaLinkEl || metaLinkEl.contains(document.activeElement);
     metaLinkEl.remove();
     metaLinkEl = null;
     metaLinkUrl = null;
     if (linkFocused) doneBtn.focus({ preventScroll: true });
    }
   }
   let focusedRow: HTMLElement | null = null;
   if (document.activeElement instanceof HTMLElement && jobsList.contains(document.activeElement)) {
    let cur: HTMLElement | null = document.activeElement;
    while (cur && cur.parentElement !== jobsList) cur = cur.parentElement;
    if (cur?.dataset.jobKey) focusedRow = cur;
   }
   const focusedKey = focusedRow?.dataset.jobKey ?? null;
   const focusedNameKey = focusedRow?.dataset.jobNameKey ?? null;
   const kept = new Map<string, HTMLElement>();
   for (const node of jobsList.children) if (node instanceof HTMLElement && node.dataset.jobKey) kept.set(node.dataset.jobKey, node);
   const jobs = check.jobs ?? [];
   const seenKeys = new Map<string, number>();
   const seenNames = new Map<string, number>();
   const jobNodes: HTMLElement[] = [];
   let hasLiveJob = false;
   let restoreFocusEl: HTMLElement | null = null;
   for (const job of jobs) {
    const info = ciJobRow(job, now, { stale });
    if (info.live) hasLiveJob = true;
    const idTag = info.url ? "url" : "name";
    const idVal = info.url ?? info.name;
    const baseId = JSON.stringify([idTag, idVal]);
    const occ = seenKeys.get(baseId) ?? 0;
    seenKeys.set(baseId, occ + 1);
    const key = JSON.stringify([idTag, idVal, occ]);
    const nameOcc = seenNames.get(info.name) ?? 0;
    seenNames.set(info.name, nameOcc + 1);
    const nameKey = JSON.stringify([info.name, nameOcc]);
    const jobSig = JSON.stringify([job, stale]);
    const prev = kept.get(key);
    const wantTag = info.url ? "a" : "div";
    const canReuse = !!prev && prev.tagName.toLowerCase() === wantTag && (!info.url || prev.getAttribute("href") === info.url);
    if (canReuse) {
     if (prev.dataset.jobSig !== jobSig) populateJobRow(prev, key, nameKey, jobSig, info);
     jobNodes.push(prev);
     continue;
    }
    const rowEl = info.url ? makeLink("ci-job-row ci-job-link", info.url) : el("div", "ci-job-row");
    populateJobRow(rowEl, key, nameKey, jobSig, info);
    if ((focusedKey !== null && key === focusedKey) || (focusedNameKey !== null && nameKey === focusedNameKey)) {
     restoreFocusEl = rowEl;
    }
    jobNodes.push(rowEl);
   }
   jobsList.setAttribute("aria-label", view.sheetSectionHeader);
   if (!jobNodes.length) {
    const emptyText = view.sheetEmptyText;
    const prevEmpty = jobsList.firstElementChild instanceof HTMLElement && jobsList.firstElementChild.classList.contains("ci-sheet-empty") ? jobsList.firstElementChild : null;
    if (prevEmpty && prevEmpty.textContent === emptyText) jobNodes.push(prevEmpty);
    else jobNodes.push(el("p", "ci-sheet-empty", emptyText));
   }
   const pinned = focusedRow && jobNodes.includes(focusedRow) ? focusedRow : null;
   placeRows(jobsList, jobNodes, pinned);
   if (focusedRow && !pinned) {
    if (restoreFocusEl && restoreFocusEl.tagName.toLowerCase() === "a") {
     restoreFocusEl.focus({ preventScroll: true });
    } else {
     doneBtn.focus({ preventScroll: true });
    }
   }
   body.scrollTop = savedScroll;
   lastHasLiveJob = hasLiveJob;
   sheet.hasLiveJob = hasLiveJob;
   this.syncCiCheckTick();
  };
  const sheet = {
   dialog,
   checkId: initial.id,
   topic,
   hasLiveJob: false,
   update: (checks: readonly TranscriptCiCheck[], checkingIds: ReadonlySet<string>) => {
    const found = checks.find(c => c.id === initial.id);
    if (!found) {
     renderSnapshot(lastSnapshot, true, false);
     return;
    }
    renderSnapshot(found, false, checkingIds.has(found.id));
   },
  };
  this.ciSheet = sheet;
  renderSnapshot(initial, false, initialChecking);
  dialog.addEventListener("close", () => {
   dialog.remove();
   if (this.ciSheet === sheet) {
    this.ciSheet = null;
    this.syncCiCheckTick();
   }
  }, { once: true });
  openModal(dialog, {
   kind: "sheet",
   title: headerTitle,
   trigger: trigger ?? undefined,
   fallback: () => {
    const row = this.body.querySelector<HTMLElement>(`.chat-ci-row[data-check-id="${CSS.escape(initial.id)}"]`);
    if (row?.tagName.toLowerCase() === "button") return row;
    return this.input.isConnected && !this.input.disabled ? this.input : this.topicsButton;
   },
  });
 }
 /** The review's conversation in a sheet. It reads again while open, finished or not: herdr can
  *  serve a finished run's last cached export while it refreshes the final one, so a read that
  *  stops at the first page could leave the verdict unread. A pending review reads every 1.5 s, a
  *  finished one every 5 s; a read with nothing new leaves the sheet as it is. */
 openReview(review: TranscriptReview, topic = "") {
  this.subagentSheet?.close();
  this.ciSheet?.dialog.close();
  const dialog = el("dialog", "subagent-sheet review-sheet");
  this.subagentSheet = dialog;
  const header = el("header"); header.append(el("strong", "", reviewSheetTitle(review)), button("Done", () => dialog.close()));
  const messages = el("div", "chat-transcript"), notice = el("p", "interaction-status");
  messages.append(chatSkeleton());
  const unfolded = new Set<string>();
  const earlier = button("Earlier messages", () => { void load(true); }); earlier.className = "chat-earlier button-plain button-compact"; earlier.hidden = true;
  dialog.append(header, notice, messages); document.body.append(dialog);
  const pollMs = reviewIsFinished(review) ? 5000 : 1500;
  let open = true, busy = false, olderQueued = false, stopPolling = false, page: TranscriptPage | null = null, entries: Entry[] = [], before: string | undefined, timer: number | undefined;
  const shown = (from: TranscriptPage | null) => JSON.stringify([from?.working ?? null, currentPlan(from, entries)]);
  const load = async (older: boolean) => {
   // A refusal for good (stopPolling) ends every read: a poll's, an Earlier press queued behind
   // the read that was refused, and any later press.
   if (!open || this.disposed || stopPolling || (older && !before)) return;
   // Earlier pressed during a background read runs right after it. The button is never
   // disabled for a read: disabling it would take its keyboard focus.
   if (busy) { olderQueued ||= older; return; }
   busy = true; clearTimeout(timer);
   const session = page?.session_id;
   try {
    const next: TranscriptPage = parseTranscriptPage(await Desk.reviewTranscript(this.token, review.run_id, topic, older ? "" : page?.after ?? "", older ? before! : "", older ? "" : before ?? ""));
    // herdrup #1121: a review's page carries its run id as session_id; never show another session's.
    if (next.session_id !== review.run_id) throw new Error("This server can't show a review's conversation.");
    if (!open || this.disposed || (older && (next.session_id !== session || page?.session_id !== session))) return;
    const fromSkeleton = !!messages.querySelector(".sk-region");
    const follow = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 8, height = messages.scrollHeight;
    const prior = page, priorShown = shown(prior);
    if (page?.session_id !== next.session_id) { entries = []; before = next.before; }
    entries = mergeTranscript(entries, next.entries, { older, resent: next.resent });
    if (!older) entries = applyOriginUpdates(entries, next.origin_updates);
    if (older) before = next.before; else page = next;
    notice.textContent = "";
    // A poll with nothing new keeps the drawn sheet: its focus, selection and open rows.
    if (!older && prior && !next.entries.length && !next.origin_updates?.length && !next.resent?.length && shown(page) === priorShown) return;
    const expanded = openDisclosures(messages);
    const reviewLive = (!reviewIsFinished(review) || !!page?.working) && !this.guestPaused;
    const drawn = drawnRows(messages);
    const rows = transcriptRows(entries, page?.working, page?.subagents), working = unshownWorking(rows, reviewLive, page?.working);
    const nodes = rows.map(row => {
     const node = this.renderRow(row, unfolded, reviewLive, { topic, subagent: "", review: review.run_id }, working, drawn.get(row.id));
     node.dataset.id = row.id;
     for (const [key, d] of disclosures(node, row.id)) d.open = expanded.has(key);
     return node;
    });
    const plan = currentPlan(page, entries);
    if (plan.length) nodes.push(this.renderPlan(plan, messages, page?.session_id));
    placeRows(messages, [earlier, ...nodes]);
    if (fromSkeleton && motionMode() !== "still") {
     messages.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
    }
    if (older) messages.scrollTop += messages.scrollHeight - height;
    else if (follow) messages.scrollTop = messages.scrollHeight;
   } catch (error) {
    if (cursorExpired(error)) { page = null; entries = []; before = undefined; }
    else if (open) {
     const msg = errorText(error);
     notice.textContent = msg;
     if (messages.querySelector(".sk-region")) placeRows(messages, [earlier]);
     // A refusal for good (no review support, the review gone) stops reading, before or after a page.
     if (msg === "This server can't show a review's conversation." || msg === "This review's conversation can't be found.") {
      stopPolling = true;
     }
    }
   } finally {
    busy = false; earlier.hidden = !before;
    const olderNext = olderQueued && !!before; olderQueued = false;
    if (olderNext) void load(true);
    else if (open && !this.disposed && !stopPolling) timer = window.setTimeout(() => { void load(false); }, pollMs);
   }
  };
  dialog.addEventListener("close", () => { open = false; clearTimeout(timer); dialog.remove(); if (this.subagentSheet === dialog) this.subagentSheet = null; }, { once: true });
  dialog.showModal(); void load(false);
 }
 /** The running subagents' times, in the chat and in an open topic's (both in the page's body). */
 private tickSubagents() {
  const now = Date.now();
  for (const detail of this.body.querySelectorAll<HTMLElement>(".chat-subagent-detail[data-started]")) {
   const started = Number(detail.dataset.started);
   const text = subagentRow({ id: "", status: "running", started_ms: started, last_intent: detail.dataset.intent || null, has_transcript: false }, now).detail;
   const sep = text.lastIndexOf(" · ");
   if (started > 0 && sep >= 0) {
    detail.replaceChildren(document.createTextNode(text.slice(0, sep + 3)), el("span", "chat-subagent-elapsed", text.slice(sep + 3)));
   } else if (started > 0 && text) {
    detail.replaceChildren(el("span", "chat-subagent-elapsed", text));
   } else {
    detail.textContent = text;
   }
  }
 }
 openSubagent(id: string) {
  this.subagentSheet?.close();
  this.ciSheet?.dialog.close();
  const dialog = el("dialog", "subagent-sheet");
  this.subagentSheet = dialog;
  const header = el("header"); header.append(el("strong", "", id), button("Done", () => dialog.close()));
  const messages = el("div", "chat-transcript"), notice = el("p", "interaction-status");
  messages.append(chatSkeleton());
  // The sheet's own conversation: the handovers its reader unfolds stay unfolded while it is open.
  const unfolded = new Set<string>();
  const earlier = button("Earlier messages", () => { void load(true); }); earlier.className = "chat-earlier button-plain button-compact"; earlier.hidden = true;
  dialog.append(header, notice, messages); document.body.append(dialog);
  let open = true, busy = false, olderQueued = false, page: TranscriptPage | null = null, entries: Entry[] = [], before: string | undefined, timer: number | undefined;
  const load = async (older: boolean) => {
   if (!open || this.disposed || (older && !before)) return;
   // As the review sheet: Earlier waits for a read in flight, and is never disabled for one.
   if (busy) { olderQueued ||= older; return; }
   busy = true; clearTimeout(timer);
   const session = page?.session_id;
   try {
    const next: TranscriptPage = parseTranscriptPage(await Desk.chatTranscript(this.token, older ? "" : page?.after ?? "", older ? before! : "", id, older ? "" : before ?? ""));
    if (!open || this.disposed || (older && (next.session_id !== session || page?.session_id !== session))) return;
    const fromSkeleton = !!messages.querySelector(".sk-region");
    const follow = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 8, height = messages.scrollHeight;
    if (page?.session_id !== next.session_id) { entries = []; before = next.before; }
    entries = mergeTranscript(entries, next.entries, { older, resent: next.resent });
    if (!older) entries = applyOriginUpdates(entries, next.origin_updates);
    if (older) before = next.before; else page = next;
    const expanded = openDisclosures(messages);
    const subagentLive = !!page?.working && !this.guestPaused;
    const drawn = drawnRows(messages);
    const rows = transcriptRows(entries, page?.working, page?.subagents), working = unshownWorking(rows, subagentLive, page?.working);
    const nodes = rows.map(row => {
     const node = this.renderRow(row, unfolded, subagentLive, { topic: "", subagent: id, review: "" }, working, drawn.get(row.id));
     node.dataset.id = row.id;
     for (const [key, d] of disclosures(node, row.id)) d.open = expanded.has(key);
     return node;
    });
    const plan = currentPlan(page, entries);
    if (plan.length) nodes.push(this.renderPlan(plan, messages, page?.session_id));
    placeRows(messages, [earlier, ...nodes]);
    if (fromSkeleton && motionMode() !== "still") {
     messages.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
    }
    if (older) messages.scrollTop += messages.scrollHeight - height;
    else if (follow) messages.scrollTop = messages.scrollHeight;
    notice.textContent = "";
   } catch(error) {
    // herdr expired a cursor: the sheet starts over from its newest page at the next read.
    if (cursorExpired(error)) { page = null; entries = []; before = undefined; }
    else if (open) {
     notice.textContent = errorText(error);
     if (messages.querySelector(".sk-region")) placeRows(messages, [earlier]);
    }
   }
   // Earlier shows only while a cursor is held, however the read ended: an expired cursor hides
   // it until a newest page brings one, a failed newest-page read included.
   finally {
    busy = false; earlier.hidden = !before;
    const olderNext = olderQueued && !!before; olderQueued = false;
    if (olderNext) void load(true);
    else if (open && !this.disposed) timer = window.setTimeout(() => { void load(false); }, 1500);
   }
  };
  dialog.addEventListener("close", () => { open = false; clearTimeout(timer); dialog.remove(); if (this.subagentSheet === dialog) this.subagentSheet = null; }, { once: true });
  dialog.showModal(); void load(false);
 }
 private workSummary(_details: HTMLDetailsElement): HTMLElement {
  const summary = el("summary"), chevron = el("span", "chat-work-chevron");
  chevron.setAttribute("aria-hidden", "true"); summary.append(chevron);
  void symbol("chevron.right", 10, "bold").then(icon => chevron.replaceChildren(icon));
  return summary;
 }
 renderWork(work: WorkRow, liveChat = this.chatLive(), showDetails = chatShowDetails(), working?: TranscriptWorking | null): HTMLElement {
  // One part in both views, and when the first step moves it into a disclosure of its own.
  const thoughtContent = () => {
   const text = work.thoughts.join("\n\n"), content = markdown(text);
   content.dataset.part = `thought:${work.id}`;
   this.bindMessageMenu(content, text, true);
   return content;
  };
  const renderStepList = (runningIds: ReadonlySet<string>) => {
   const list = el("div", "chat-work-list");
   for (const step of work.steps) {
    const detail = el("details", "chat-tool"); detail.dataset.id = step.id;
    const title = el("summary");
    const statusCls = isStepFailed(step) ? "failed" : (step.status ?? "");
    const marker = runningIds.has(step.id) ? workingDots(true) : el("span", `tool-dot ${statusCls}`.trim());
    title.append(marker, el("code", "", step.tool ?? ""), el("span", "", step.intent ?? ""));
    detail.append(title);
    if (step.detail) detail.append(el("pre", "", step.detail));
    else if (step.error) detail.append(el("pre", "", step.error));
    list.append(detail);
   }
   return list;
  };
  if (!showDetails) {
   const group = el("section", "chat-work chat-work-is-simple");
   const live = liveChat && work.live;
   const running = liveWorkSteps(work, liveChat);
   const runningIds = new Set(running.map(step => step.id));
   const hasThoughts = work.thoughts.length > 0;
   const summaryInfo = summarizeWorkSteps(work.steps, hasThoughts);
   const lineText = live
    ? liveWorkLabel(work, working, summaryInfo.failedCount)
    : summaryInfo.text;
   if (!lineText) return group;
   const details = el("details", "chat-work-simple"); details.dataset.id = `w:${work.id}`;
   if (summaryInfo.failedCount > 0) details.dataset.failed = "true";
   const summary = el("summary");
   if (live) summary.append(workingDots(true));
   summary.append(el("span", "chat-work-simple-text", lineText));
   const chevron = el("span", "chat-work-chevron");
   chevron.setAttribute("aria-hidden", "true");
   void symbol("chevron.right", 10, "bold").then(icon => chevron.replaceChildren(icon));
   summary.append(chevron);
   details.append(summary);
   if (work.steps.length) details.append(renderStepList(runningIds));
   if (hasThoughts) {
    const content = thoughtContent();
    if (work.steps.length) {
     const thought = el("details", "chat-thought"); thought.dataset.id = `t:${work.id}`;
     const ts = this.workSummary(thought);
     ts.append(el("strong", "", "Thought"));
     thought.append(ts, content);
     details.append(thought);
    } else {
     const thoughtBody = el("div", "chat-work-simple-thought");
     thoughtBody.append(content);
     details.append(thoughtBody);
    }
   }
   group.append(details);
   return group;
  }
  const group = el("section", "chat-work");
  const thought = work.thoughts.at(-1);
  if (thought) {
   const details = el("details", "chat-thought"); details.dataset.id = `t:${work.id}`;
   const summary = this.workSummary(details);
   const line = thought.split(/\r?\n/)[0] ?? thought, end = line.indexOf(". ");
   const preview = inlineMarkdown(end < 0 ? line : line.slice(0, end + 1)); preview.className = "thought-preview";
   summary.append(el("strong", "", "Thought"), preview);
   details.append(summary, thoughtContent()); group.append(details);
  }
  if (work.steps.length) {
   const details = el("details", "chat-work-steps"); details.dataset.id = `s:${work.id}`;
   const duration = chatDuration(work.endMs - work.startMs);
   const summary = this.workSummary(details), label = el("span");
   const live = liveChat && work.live;
   const running = liveWorkSteps(work, liveChat);
   const runningIds = new Set(running.map(step => step.id));
   const heading = live ? "Working" : work.live ? "Activity" : `Worked for ${duration}`;
   label.append(el("span", "", heading), el("span", "work-count", ` · ${work.steps.length} step${work.steps.length === 1 ? "" : "s"}`));
   summary.append(label);
   details.append(summary, renderStepList(runningIds)); group.append(details);
   if (running.length) {
    const active = el("div", "chat-running-steps"); active.dataset.findSkip = "";
    for (const step of running) {
     const item = el("details", "chat-running-step"); item.dataset.id = `r:${step.id}`;
     const title = el("summary");
     const head = el("span", "chat-running-step-head");
     head.append(workingDots(true));
     if (step.tool) head.append(el("code", "", step.tool));
     head.append(el("span", "chat-running-step-intent", step.intent ?? ""));
     title.append(head);
     const preview = runningCommandPreview(step.detail);
     if (preview && preview !== step.intent) title.append(el("span", "chat-running-cmd", preview));
     item.append(title);
     if (step.detail) item.append(el("pre", "", step.detail));
     active.append(item);
    }
    group.append(active);
   }
  }
  return group;
 }
 renderQuestion(entry: Entry, pending?: TranscriptPage["pending_ask"], showLink = true, useLocalAnswer = true): HTMLElement {
  const answer = entry.answer ?? (useLocalAnswer ? this.localAnswers.get(entry.id) : undefined);
  // Dismissed here (agent.dismiss_ask): Cancelled now, before the transcript's form_status.
  const status = entry.form_status ?? (this.localDismissed.has(entry.id) ? "cancelled" : null);
  const active = !answer && !status && pending?.id === entry.id ? pending : undefined;
  const questions = entry.questions ?? active?.questions ?? [];
  const card = el("section", "chat-question");
  card.dataset.state = answer ? "answered" : active ? "open" : "unanswered";
  const row = el("div", showLink ? "chat-message chat-question-row" : "chat-question-row");
  row.append(card);
  const surface: "chat" | "sheet" = showLink ? "chat" : "sheet";
  if (showLink) {
   const open = button("Open question", () => this.openQuestion(entry.id));
   open.className = "chat-question-open button-plain button-compact";
   open.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.open);
   row.append(open);
  }
  // A guest answers as the owner does unless the host keeps answers for the owner (ChatAskCard,
  // ChatView.swift:1738-1870).
  const viewer = this.viewer();
  const waiting = waitingForOwner(viewer, this.answersRefused);
  const form = entry.form ?? (pending?.id === entry.id ? pending.form : null) ?? null;
  if (form || entry.form_answer) { this.renderFormQuestion(card, entry, form, status ? undefined : pending, viewer, waiting, surface, status); return row; }
  card.append(el("p", "chat-question-title", questions.map(question => question.question).join("\n")));
  if (answer) {
   const chosen = el("p", "chat-question-answer", "✓ " + chooser(viewer, waiting));
   chosen.append(el("strong", "", answer.join(", "))); card.append(chosen); return row;
  }
  // A plain ask settles with form_status too (herdr #484): cancelled by Dismiss or Esc, or timed out.
  if (!active) { card.append(el("p", "chat-question-note", status === "cancelled" ? "Cancelled" : status === "timed_out" ? "Timed out without an answer" : "Not answered")); return row; }
  const options = el("div", "chat-question-options");
  const question = questions[0];
  const problem = this.answerProblem?.askID === entry.id ? this.answerProblem : null;
  const terminalOnly = !!problem && problem.offersTerminal && !problem.retryable;
  const answerable = canAnswer(active, waiting);
  const canSelect = answerable && !terminalOnly;
  const retrying = this.answering && this.legacyRetrying?.askID === entry.id ? this.legacyRetrying : null;
  const retryOption = waiting === null && canSelect
   ? (retrying && question?.options.includes(retrying.option) ? retrying.option
    : problem?.retryable && problem.retryOption !== undefined && question?.options.includes(problem.retryOption) ? problem.retryOption
    : null)
   : null;
  question?.options.forEach((option, index) => {
   let choice: HTMLElement;
   if (canSelect) {
    const focusKey = ASK_FOCUS.legacyOption(index);
    const b = button("", () => { void this.answer(active.id, option, surface, focusKey); });
    b.disabled = this.answering;
    b.setAttribute(ASK_FOCUS_ATTR, focusKey);
    choice = b;
   } else {
    choice = el("div");
   }
   choice.append(el("span", "", option));
   const primary = canSelect && retryOption === null && index === (question.recommended ?? 0);
   choice.className = `chat-question-option${canSelect ? primary ? " primary" : "" : " readonly"}`;
   options.append(choice);
  });
  card.append(options);
  if (waiting !== null) {
   const line = el("p", "chat-question-waiting");
   line.append(el("span", "chat-question-waiting-dot"), el("span", "", `WAITING FOR ${waiting.toUpperCase()} TO ANSWER`));
   card.append(line);
   // Dismiss still shows while waiting, so its refusal must too (herdrup#782, #787).
   if (problem) {
    const note = el("p", "chat-question-problem", problem.message); note.setAttribute("role", "status");
    card.append(note);
   }
  } else {
   if (problem) {
    const note = el("p", "chat-question-problem", problem.message); note.setAttribute("role", "status");
    card.append(note);
   }
   const offerTerminal = retrying ? retrying.offersTerminal : problem ? problem.offersTerminal : !answerable;
   const makeRetry = (option: string) => {
    const retry = button(this.answering ? "Sending…" : "Retry", () => { void this.answer(active.id, option, surface, ASK_FOCUS.retry, { offersTerminal: offerTerminal }); });
    retry.className = "chat-question-retry";
    retry.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.retry);
    retry.disabled = this.answering;
    if (this.answering) { retry.setAttribute("aria-busy", "true"); retry.prepend(spinner()); }
    return retry;
   };
   const makeTerminal = () => {
    const terminal = button("Answer in Terminal", () => { void this.chooseMode("terminal"); });
    terminal.className = "chat-question-terminal";
    terminal.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.terminal);
    return terminal;
   };
   if (retryOption !== null && offerTerminal) {
    const actions = el("div", "chat-question-actions");
    actions.append(makeRetry(retryOption), makeTerminal());
    card.append(actions);
   } else if (retryOption !== null) {
    card.append(makeRetry(retryOption));
   } else if (offerTerminal) {
    card.append(makeTerminal());
   }
  }
  // ChatAskCard.dismissButton (herdrup #781): its own line under the options, 8 above; herdr's
  // dismissable alone decides, a guest waiting for the owner included (herdrup #787).
  if (active.dismissable === true) {
   const dismiss = button("Dismiss", () => { void this.dismissAsk(active.id, surface); });
   dismiss.className = "chat-question-dismiss button-plain";
   dismiss.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.dismiss);
   dismiss.disabled = this.answering;
   card.append(dismiss);
  }
  return row;
 }
 /** omp's HTML-form ask (owner 2026-11-10, proposal B): the stepper while it waits, the answers
  *  once given. Answering needs a host with capabilities.ask_form and herdr's form_answerable;
  *  otherwise the form shows read-only with "Answer in Terminal", or a guest waits for the owner.
  *  `status`: how it settled (form_status, or Cancelled once dismissed here). */
 renderFormQuestion(card: HTMLElement, entry: Entry, form: AskForm | null, pending: TranscriptPage["pending_ask"], viewer: Viewer, waiting: string | null, surface: "chat" | "sheet", status: AskFormStatus | null) {
  card.classList.add("ask-form");
  const local = entry.form_answer ? undefined : this.localFormAnswers.get(entry.id);
  const answers = entry.form_answer ?? local?.answers;
  if (answers || status) {
   card.dataset.state = "answered";
   const credit: AnswerCredit = !viewer.guest ? "you" : waiting === null ? "anyone" : { owner: waiting };
   card.append(...askFormAnswered(form, answers ?? [], status, credit, local?.sent ?? false));
   return;
  }
  const active = pending?.id === entry.id ? pending : undefined;
  if (!active || !form) {
   card.dataset.state = "unanswered";
   if (form?.intro) card.append(el("p", "ask-form-intro", form.intro));
   card.append(el("p", "chat-question-note", "Not answered"));
   return;
  }
  card.dataset.state = "open";
  let state = this.formStates.get(entry.id);
  if (!state) { state = askFormState(form); this.formStates.set(entry.id, state); }
  const problem = this.answerProblem?.askID === entry.id ? this.answerProblem : null;
  const terminalOnly = !!problem && problem.offersTerminal && !problem.retryable;
  card.append(...askFormCard({
   form, state, waiting,
   answerable: !!this.view?.askForm && active.form_answerable === true && waiting === null && !terminalOnly,
   sending: this.answering,
   problem,
   surface,
   changed: () => { this.askRecovery.clearAsk(entry.id); this.drawChat(false); },
   submit: values => { void this.answerForm(entry.id, values, () => draftAnswers(form, state.draft), surface); },
   terminal: () => { void this.chooseMode("terminal"); },
   // AskFormStepper.dismissLink (herdrup #781): herdr's dismissable, where this viewer answers.
   dismiss: active.dismissable === true ? () => { void this.dismissAsk(entry.id, surface); } : null,
  }));
 }
 openQuestion(id: string) {
  this.questionSheet?.close();
  const dialog = el("dialog", "subagent-sheet chat-question-sheet");
  const header = el("header"); header.append(el("strong", "", "Question"), button("Done", () => dialog.close()));
  const content = el("div", "chat-transcript");
  dialog.append(header, content); document.body.append(dialog);
  this.questionSheet = dialog;
  const session = this.chat?.session_id;
  let signature = "";
  let questionNode: HTMLElement | null = null;
  let contextNode: HTMLDetailsElement | null = null;
  let contextText: string | null = null;
  const refresh = () => {
   const pending = this.chat?.pending_ask;
   const index = this.entries.findIndex(entry => entry.kind === "ask" && entry.id === id);
   const entry = this.entries[index] ?? (pending?.id === id ? {kind:"ask", id, ts_ms:0, questions:pending.questions, form:pending.form} : undefined);
   let prompt: Entry | undefined;
   for (let i = index < 0 ? this.entries.length - 1 : index - 1; i >= 0; i--) {
    if (this.entries[i]!.kind === "summary") break;
    if (this.entries[i]!.kind === "user") { prompt = this.entries[i]; break; }
   }
   const next = JSON.stringify([entry, prompt, ...this.questionKey(id)]);
   if (next === signature) return; signature = next;
   const state = this.formStates.get(id);
   const prevCard = questionNode?.querySelector<HTMLElement>(".ask-form") ?? null;
   const prevHeight = state?.stepDir && prevCard ? prevCard.getBoundingClientRect().height : null;
   const capturedFocus = content.childElementCount > 0 ? captureAskCardFocus(content) : null;
   const explicitFormFocus = state?.focusOther === "sheet" || state?.focusOption?.surface === "sheet";
   if (!entry || session !== this.chat?.session_id) {
    this.askRecovery.clearSurface("sheet");
    content.replaceChildren(el("p", "", "This question is no longer available."));
    questionNode = null;
    contextNode = null;
    contextText = null;
    return;
   }
   const rendered = this.renderQuestion(entry, pending, false);
   const nextContextText = prompt?.text ? prompt.text : null;
   if (!nextContextText) {
    contextNode = null;
    contextText = null;
   } else if (!contextNode || contextText !== nextContextText) {
    const nextContext = el("details", "chat-question-context");
    nextContext.open = contextNode?.open ?? false;
    const summary = el("summary", "", "Show context");
    summary.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.contextSummary);
    nextContext.append(summary, markdown(nextContextText));
    contextNode = nextContext;
    contextText = nextContextText;
   }
   placeRows(content, contextNode ? [rendered, contextNode] : [rendered], contextNode);
   questionNode = rendered;
   if (state?.stepDir) {
    const dir = state.stepDir;
    state.stepDir = 0;
    const newCard = rendered.querySelector<HTMLElement>(".ask-form");
    if (newCard) animateAskFormStep(newCard, prevHeight, dir);
   }
   if (capturedFocus) {
    restoreAskCardFocus(content, capturedFocus, {
     askID: id,
     surface: "sheet",
     sending: this.answering,
     hasProblem: this.answerProblem?.askID === id,
     recovery: this.askRecovery,
     skipControlRestore: explicitFormFocus,
    });
   }
  };
  this.refreshQuestion = refresh;
  dialog.addEventListener("close", () => {
   dialog.remove();
   this.askRecovery.clearSurface("sheet");
   if (this.questionSheet === dialog) { this.questionSheet = null; this.refreshQuestion = null; }
  }, { once:true });
  refresh(); dialog.showModal();
 }
 private renderSentAttachments(files: PromptFile[]): HTMLElement {
  return renderAttachmentStrip(files, {
   cacheScope: this.target.machineID || this.token,
   loadImage: id => Desk.gramAttachmentImage(id),
   openFile: id => Desk.gramOpenAttachment(id),
  });
 }
 private isSharedGuest(): boolean {
  return !!this.view?.guest && !opensOwnerDetails(true, this.ownerScope);
 }
 /** A quiet line for what only the agent needed: a press shows the whole note. */
 private quietNote(entry: Entry, mark: "done" | "failed" | "unknown" | "notice", text: string, open: () => void): HTMLElement {
  const card = button("", open);
  card.className = "chat-message chat-job";
  const chevron = el("span", "chat-quiet-chevron"); chevron.setAttribute("aria-hidden", "true");
  card.append(jobMark(mark), el("span", "chat-job-text", text));
  if (entry.ts_ms > 0) card.append(el("span", "chat-job-time", clock(entry.ts_ms)));
  card.append(chevron); return card;
 }
 renderNote(entry: Entry): HTMLElement {
  if (entry.source === "async_result") {
   // The line does not say which job it was: its command heads what it wrote.
   const words = jobWords(entry);
   return this.quietNote(entry, words.outcome, words.text, () => this.openNote(entry, words.text, "Background job", entry.title ?? ""));
  }
  const style = noteStyles[entry.source ?? ""];
  if (!style) {
   const text = noticeWords(entry);
   return this.quietNote(entry, "notice", text, () => this.openNote(entry, text, "Notice", entry.title ?? ""));
  }
  const icon = el("span", "chat-note-icon"); icon.setAttribute("aria-hidden", "true");
  if (appleSymbols() || !style.icon) {
   void symbol(style.symbol, 14, "medium").then(glyph => icon.append(glyph));
  } else {
   const glyph = el("span", "chat-note-glyph");
   glyph.style.setProperty("--note-icon", `url("${style.icon}")`); icon.append(glyph);
  }
  const title = (entry.title ?? "") + (entry.from ? ` · from ${entry.from}` : "");
  const card = button("", () => this.openNote(entry, title, style.label));
  card.className = "chat-message chat-note";
  card.setAttribute("aria-label", `${style.label} note: ${entry.title ?? ""}`);
  let kicker = style.label.toUpperCase();
  if (entry.ts_ms > 0) kicker += " · " + clock(entry.ts_ms).toUpperCase();
  const lines = el("span", "chat-note-lines");
  lines.append(el("span", "chat-note-kicker", kicker), el("span", "chat-note-title", title));
  const chevron = el("span", "chat-note-chevron", "›"); chevron.setAttribute("aria-hidden", "true");
  card.append(icon, lines, chevron); return card;
 }
 private fetchGitmootMessage = async (id: string) => {
  const message = await Desk.gitmootMessageShow(this.token, id);
  if (!message) throw new Error("The machine returned no message.");
  return message;
 };
 /** What agent messages are drawn with. `hold` keeps the scroller they stand in still while one opens. */
 private agentMessageView(unfolded: Set<string>, hold?: AgentMessageView["hold"]): AgentMessageView {
  const cacheScope = this.target.machineID || this.token;
  return {
   name: this.view?.name || this.target.paneID,
   pictures: !!lastBoard,
   face: agentFace,
   load: !this.isSharedGuest() && this.gitmootMessageShow ? id => loadGitmootMessage(cacheScope, id, this.fetchGitmootMessage) : null,
   loaded: id => cachedGitmootMessage(cacheScope, id),
   markdown: text => markdown(text),
   unfolded,
   open: (entry, trigger) => this.openGitmootNote(entry, trigger),
   hold,
  };
 }
 openGitmootNote(entry: Entry, trigger?: HTMLElement | null) {
  this.noteSheet?.close();
  const guest = this.isSharedGuest();
  const dialog = openGitmootNoteSheet({
   entry,
   cacheScope: this.target.machineID || this.token,
   canFetch: !guest && this.gitmootMessageShow,
   isGuest: guest,
   fetchMessage: this.fetchGitmootMessage,
   renderMarkdown: text => markdown(text),
   returnFocus: trigger,
   onClose: () => { if (this.noteSheet === dialog) this.noteSheet = null; },
  });
  this.noteSheet = dialog;
 }
 /** Shows a note's text, folded under "Show context"; with `head` that and the text at once. */
 openNote(entry: Entry, title: string, source: string, head?: string) {
  this.noteSheet?.close();
  const dialog = el("dialog", "subagent-sheet chat-note-sheet");
  const header = el("header"); header.append(el("strong", "", "Note"), button("Done", () => dialog.close()));
  const content = el("div", "chat-note-content");
  const context = el(head === undefined ? "details" : "div", "chat-question-context");
  context.append(head === undefined ? el("summary", "", "Show context") : el("p", "", head), markdown(entry.body ?? ""));
  content.append(el("h2", "", title), el("p", "chat-note-kicker", source.toUpperCase()), context);
  dialog.append(header, content); document.body.append(dialog); this.noteSheet = dialog;
  dialog.addEventListener("close", () => {
   dialog.remove(); if (this.noteSheet === dialog) this.noteSheet = null;
  }, { once: true });
  dialog.showModal();
 }
 /** What each message copies now: a reply whose page runs inside it keeps its element when its text changes. */
 private readonly messageTexts = new WeakMap<HTMLElement, string>();
 bindMessageMenu(element: HTMLElement, text: string, markdown: boolean, offersMarkdown = false) {
  this.messageTexts.set(element, text);
  element.tabIndex = 0; element.setAttribute("aria-haspopup", "menu");
  const readSelection = menuSelectionReader(element);
  const open = () => {
   const id = crypto.randomUUID();
   const selection = readSelection();
   this.messageMenu = { id, text: this.messageTexts.get(element) ?? text, markdown, selection };
   void Desk.chatMenu(id, offersMarkdown).catch(error => {
    if (!this.disposed && this.messageMenu?.id === id) { this.messageMenu = null; this.setStatus(errorText(error)); }
   });
  };
  element.addEventListener("contextmenu", event => { event.preventDefault(); open(); });
  element.addEventListener("keydown", event => {
   if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); open(); }
  });
 }
 async chooseMessageAction(id: string, item: string) {
  const message = this.messageMenu;
  if (!message || message.id !== id || this.disposed || this.mode === "terminal" || root.hidden) return;
  this.messageMenu = null;
  if (item === "Copy as Markdown") { await Desk.gramCopyText(message.text); return; }
  if (item === "Copy") {
   if (message.selection !== null) { await Desk.gramCopyText(message.selection); return; }
   const content = message.markdown ? readableMarkdown(message.text) : el("div", "chat-readable-text", message.text);
   await Desk.gramCopyText(content.textContent ?? "");
   return;
  }
  if (item !== "Select Text") return;
  const content = message.markdown ? readableMarkdown(message.text) : el("div", "chat-readable-text", message.text);
  this.selectionSheet?.close();
  // An edge sheet at the sidebar's widest (overlay.ts): the text, selectable, under its close.
  // Its body scrolls, so it takes the focus (PageDown scrolls it) and the modal's Tab trap reaches it.
  const shell = sheetShell({ title: "Select Text", cls: "chat-selection-sheet", wide: true, readable: "Message text" });
  const dialog = shell.dialog;
  shell.body.append(content); this.selectionSheet = dialog;
  dialog.addEventListener("close", () => {
   dialog.remove(); if (this.selectionSheet === dialog) this.selectionSheet = null;
  }, { once: true });
  shell.show({ initial: shell.body });
 }
 /** ChatView.dayLabel: "Today" 13 pt semibold and " 4:12 PM" regular, textFaint, centred, 4 pt above and below. */
 renderDay(ms: number): HTMLElement {
  const { day, time } = chatDayLabel(ms, new Date());
  const row = el("div", "chat-day"); row.append(el("strong", "", day), document.createTextNode(` ${time}`));
  return row;
 }
 /** `old`, the row's node on the page, is what a row of agent messages is drawn into. */
 renderRow(row: ChatRow, unfolded = this.unfoldedRelays, live = this.chatLive(), imageScope?: { topic: string; subagent: string; review: string }, working?: TranscriptWorking | null, old?: HTMLElement | null, hold?: AgentMessageView["hold"]): HTMLElement {
  if (row.kind === "day") return this.renderDay(row.ms);
  if (row.kind === "work") return this.renderWork(row, live, chatShowDetails(), working);
  if (row.kind === "job") return renderJobTimeline(row, (entry, title) => this.openNote(entry, title, "Background job", entry.title ?? ""));
  if (row.kind === "team") return renderHelperTeam(row, this.agentMessageView(unfolded, hold), !imageScope?.subagent, old);
  if (row.kind !== "entry") return renderAgentMessages(row, this.agentMessageView(unfolded, hold), old);
  return this.renderEntry(row.entry, unfolded, imageScope, hold);
 }
 /** Who reads this chat (ChatView.swift ChatViewer). */
 private viewer(): Viewer {
  return this.view?.guest ? { guest: true, me: this.view.guestSelf ?? "", owner: this.view.guestOwner ?? "" } : { guest: false };
 }
 /** Whose prompts sit on the right: a web owner reads their own chat, though through a grant. */
 private promptReader(): Viewer {
  return this.ownerScope === undefined ? this.viewer() : { guest: false };
 }
 private replyImageLoader(scope?: { topic: string; subagent: string; review: string }): ReplyImageLoader {
  const token = this.token;
  const topic = scope?.topic ?? "";
  const subagent = scope?.subagent ?? "";
  const review = scope?.review ?? "";
  const cacheScope = `${token}\0${topic}\0${subagent}\0${review}`;
  return {
   cacheScope,
   supported: this.transcriptImages,
   web: deskOffers("chatWebImage") ? { load: url => Desk.chatWebImage(url) }
    : this.transcriptWebImages ? {
     load: (_url, written) => webImageFromHost(Desk.chatReplyImageThumbnail(token, written, topic, subagent, review, THUMBNAIL_MAX_PX)),
     loadFull: written => webImageFromHost(Desk.chatReplyImageFull(token, written, topic, subagent, review)),
     // Another chat asks its own host, and may get another answer.
     key: written => `${cacheScope}\0${written}`,
    } : { open: openLink },
   loadThumbnail: async (path, maxPx) => {
    const img = await Desk.chatReplyImageThumbnail(token, path, topic, subagent, review, maxPx);
    if (!img) throw new Error("Image unavailable");
    return img;
   },
   loadFull: async (path) => {
    const img = await Desk.chatReplyImageFull(token, path, topic, subagent, review);
    if (!img) throw new Error("Image unavailable");
    return img;
   },
  };
 }
 renderEntry(entry: Entry, unfolded = this.unfoldedRelays, imageScope?: { topic: string; subagent: string; review: string }, hold?: AgentMessageView["hold"]): HTMLElement {
  if (entry.kind === "ask") return this.renderQuestion(entry, undefined, false, false);
  if (entry.kind === "note") return this.renderNote(entry);
  // A topic's or subagent's chat shows a suggestion without Start and Not now.
  if (entry.kind === "topic_suggestion") return this.renderSuggestionRow({ kind: "suggestion", id: entry.id, suggestion: suggestionFromEntry(entry) }, false);
  if (entry.kind === "plan") {
   // Swift retains this row's gap; only the footer draws the current plan.
   const gap = el("div", "chat-plan-snapshot"); gap.setAttribute("aria-hidden", "true"); return gap;
  }
  // ChatRowView .summary: a compaction, its words centred between two quiet hairlines.
  if (entry.kind === "summary") {
   const row = el("div", "chat-summary");
   row.append(el("span", "chat-summary-rule"), el("span", "chat-summary-text", entry.text ?? ""), el("span", "chat-summary-rule"));
   row.querySelectorAll(".chat-summary-rule").forEach(rule => rule.setAttribute("aria-hidden", "true"));
   return row;
  }
  // ChatRowView .turnFailed: a turn that stopped or failed, with herdr's error if any.
  if (entry.kind === "turn_end") {
   const aborted = entry.status === "aborted";
   const row = el("div", "chat-turn-failed");
   row.dataset.status = aborted ? "aborted" : "failed";
   const icon = el("span", "chat-turn-failed-icon"); icon.setAttribute("aria-hidden", "true");
   // SF Symbols on a Mac; elsewhere the matching Phosphor glyph, as the plan card's markers.
   if (appleSymbols()) void symbol(aborted ? "stop.circle" : "exclamationmark.circle", 12, "semibold").then(glyph => icon.append(glyph));
   else { const glyph = el("span", "chat-plan-fallback"); glyph.style.setProperty("--plan-icon", `url("${aborted ? stopCircleIcon : warningCircleIcon}")`); icon.append(glyph); }
   row.append(icon, el("span", "chat-turn-failed-text", aborted ? "Stopped" : `Failed${entry.error ? ` · ${entry.error}` : ""}`));
   return row;
  }
  // A handover between the Inbox and a topic (chatRelay.ts): the agent's side, under who sent it.
  if (entry.kind === "relay") {
   const row = relayRow(entry, markdown(entry.text ?? ""), unfolded);
   this.bindMessageMenu(row, entry.text ?? "", true, true);
   return row;
  }
  if (entry.kind === "user" || entry.kind === "reply") {
   const article = el("article", `chat-message ${entry.kind}`);
   let copied = entry.text ?? "";
   if (entry.kind === "user") {
    const viewer = this.promptReader();
    const sender = promptSender(viewer, entry, viewer.guest ? undefined : label => mcpAppNames.lookup(label));
    // A prompt with Gram files (GramAttachmentPrompt): its caption, then the files folded
    // under it, never herdr's download instructions.
    const sent = parseAttachmentPrompt(entry.text ?? "");
    const caption = sent ? sent.caption : entry.text ?? "";
    const comment = caption ? parseCommentPrompt(caption) : null;
    if (sender) {
     renderGuestMessage(article, {
      entry,
      sender,
      caption,
      commentBubble: comment ? renderCommentBubble(comment) : null,
      attachments: sent ? this.renderSentAttachments(sent.files) : null,
      unfolded,
      hold,
     });
    } else {
     if (!sent || caption) {
      if (comment) {
       article.append(renderCommentBubble(comment));
      } else {
       const bubble = el("div", "chat-user-text");
       bubble.append(el("span", "chat-user-content", caption)); article.append(bubble);
       this.promptLayoutDirty = true;
      }
     }
     if (sent) article.append(this.renderSentAttachments(sent.files));
    }
    if (comment) copied = comment.caption;
    else if (sent) copied = caption;
   }
   else {
    article.append(markdown(entry.text ?? "", { replyImageLoader: this.replyImageLoader(imageScope) }));
    const replyText = (entry.text ?? "").trim();
    if (canListenInEnvironment() && replyText) {
     const replyActions = el("div", "chat-reply-actions");
     replyActions.append(createListenButton(() => replyListener.listen(entry.id, entry.text ?? "")));
     article.append(replyActions);
    }
   }
   this.bindMessageMenu(article, copied, entry.kind === "reply", entry.kind === "reply");
   return article;
  }
  const details = el("details", "chat-step");
  const label = entry.kind === "thinking" ? "Thinking" : entry.kind === "step" ? `${entry.tool ?? "Tool"}: ${entry.intent ?? ""} · ${entry.status ?? ""}` : entry.title ?? entry.kind;
  details.append(el("summary", "", label));
  details.append(markdown(entry.text ?? entry.body ?? entry.detail ?? entry.error ?? entry.status ?? JSON.stringify(entry, null, 2)));
  return details;
 }
 /** A send and the pane's stored draft, in this order:
  *  (1) at the click the composer's text becomes the send's reservation (PaneDraft.reserve),
  *      stored in click order, before any edit that follows: a reload brings it back
  *      (composerDraft.ts: Not sent when this page said, going away, that it never went out;
  *      else "Might have been sent"). A reservation storage refused leaves the text in the field;
  *  (2) only the dispatch waits, behind earlier terminal input (inputQueue); a send cancelled
  *      before it (the composer closed) brings its text back;
  *  (3) the send's dispatch (DraftSend.dispatch) marks it sending, makes the Desk call, and
  *      settles it: the Desk resolving takes it out, the Desk rejecting brings it back
  *      (Desk.chatPrompt rejects only a write that definitely didn't go out, or the host refused).
  *      Stored while the Desk has it, a reload shows it as text that may have been sent. A
  *      reservation "gone" (released first) sends and puts back nothing; one storage "refused"
  *      to mark sending sends nothing and is released. A failure after the dispatch resolved
  *      puts nothing back (the text went out).
  *  The composer itself refuses no text: each Desk decides what a pane takes (a plain terminal's
  *  line break: one bracketed paste where the machine can write one, desktop and browser alike). */
 /** Whether a send would do nothing now. */
 private sendBlocked(): boolean {
  return this.disposed || this.reconnecting || !!this.guestPaused || this.sending || this.dictation.busy;
 }
 /** Keeps the composer's message until the agent is signed in. False: it stays in the field, with
  *  its files, or because storage refused it. */
 private holdForSignIn(signIn: SignIn): boolean {
  const first = signIn.waiting;
  let text = this.input.value;
  // One message waits: a second one joins it, in its place in the draft.
  if (first) { this.draft.saveDraft(""); signIn.takeBack(first); text = `${first.text}\n\n${text}`; this.input.value = text; }
  const stored = this.draft.saveDraft(text);
  if (this.attachments.length) { signIn.holdInBox(text); return false; }
  const send = stored ? this.draft.reserve(text) : null;
  if (send?.outcome !== "reserved") { this.composerNote("Couldn't save the draft; not sent.", "send"); return false; }
  signIn.hold(text, send);
  return true;
 }
 /** Sends what the composer holds, or the message that waited for the agent's sign-in. True once
  *  it went out, or waits for that. */
 async sendPrompt(waited?: { text: string; send: DraftSend }): Promise<boolean> {
  const text = waited?.text ?? this.input.value;
  // Under an open topic the same send goes to the topic (topicCall); a closed topic takes none.
  const topic = waited ? null : this.sendsToTopic();
  if (this.sendBlocked() || topic?.closed() || (!text.trim() && !this.attachments.length)) { waited?.send.cancel(); return false; }
  // A command of the "/" list runs instead: it is no message.
  if (!topic && !waited && this.slash?.submit()) return false;
  // A failed key send leaves the agent's input line unknown: say so, with the text kept, rather
  // than doing nothing. A topic's send (agent.topics.send) never goes through that line.
  if (!topic && this.inputFailed) { waited?.send.cancel(); this.composerNote(INPUT_FAILED_RECONNECT_NOTE, "stream"); return false; }
  if (!topic && !waited && this.mode === "chat" && this.signIn?.waits()) return this.holdForSignIn(this.signIn);
  const hasAttachments = !waited && this.attachments.length > 0;
  // The send settles where it was sent from (#532): its draft and its topic as at the click, not
  // whichever the composer shows when the reply comes back.
  const draftKey = this.draftKey, draft = this.draft;
  const refuse = (text: string) => this.noteTo(topic, text, "send");
  // Motion spec §1, all in the tap's frame: the composer clearing (its height shrinking on the
  // bubble's curve), the press, the bubble entering and the chat gliding to it.
  const mode = motionMode();
  if (mode === "full" && !hasAttachments) {
   this.input.style.transition = `height ${SPEC.bubble.duration}ms ${SPEC.bubble.ease}`;
   window.setTimeout(() => { this.input.style.transition = ""; }, SPEC.bubble.duration + 20);
  }
  // The reservation (rule 1) is taken now, ahead of the next edit; the field clears with it (the
  // draft shows without the text). Refused by storage, the text stays in the field, unsent.
  const send = waited?.send ?? (hasAttachments ? null : this.draft.reserve(text));
  if (send && send.outcome !== "reserved") {
   if (send.outcome === "refused") refuse("Couldn't save the draft; not sent.");
   return false;
  }
  this.queuedSend = send;
  // The send wakes a sleeping agent. asleep is what the page showed before: a send that doesn't go
  // out brings it back, its Wake button included.
  const asleep = this.hibernation.phase === "sleeping" || this.hibernation.phase === "wake_failed" ? this.hibernation : null;
  if (asleep) this.setHibernation(reduceHibernation(asleep, { type: "wake_start" }));
  // herdr gave up on this send, not on the wake it started.
  let stillWaking = false;
  // True once Desk.chatPrompt resolved: the text went out, and nothing puts it back.
  let dispatched = false;
  if (mode === "full") {
   // Clearing the field swaps Send for Saved Prompts in this frame, so the press plays on the
   // trailing action slot: whichever of the two now shows (spec §3, as iOS).
   const trailing = this.send.hidden ? this.prompts.button : this.send;
   trailing.animate([
    { transform: "scale(1)", easing: "ease-out" },
    { transform: "scale(0.88)", offset: SPEC.press.down, easing: SPEC.bubble.ease },
    { transform: "scale(1)" },
   ], { duration: SPEC.press.duration });
  }
  // Only against a loaded transcript (TranscriptStore.stageOutgoing's hasSnapshot): the first
  // page would otherwise count every old prompt as new and could take the bubble (#139). A
  // topic's bubble is the topic's to draw (TopicComposer.stage).
  const outgoing: Outgoing | null = topic || (this.mode === "chat" && !this.plainTerminal && this.chat)
   ? { id: `outgoing:${++this.outgoingCount}`, text: text.trim(), files: (waited ? [] : this.attachments).map(a => ({ name: a.name, isImage: a.isImage })), guest: this.view?.guest ? this.view.guestSelf ?? "" : "", state: "sending", until: Date.now() + CHAT_SEND_FOLLOW_MS } : null;
  const staged = outgoing && topic ? topic.stage(outgoing) : null;
  let sameTextConflict = false;
  if (outgoing && !staged) {
   for (const existing of this.outgoing) {
    if (!outgoingTextMatches(existing, outgoing)) continue;
    sameTextConflict = true;
    const existingRecord = this.paneSends.get(existing.id);
    if (existingRecord && existingRecord.enterState === "none") existingRecord.recoveryInvalidated = true;
   }
  }
  const record: PaneSendRecord = {
   id: outgoing?.id ?? `send:${++this.outgoingCount}`,
   tracking: outgoing !== null && !staged ? "outbox" : "detached",
   receipt: "pending",
   enterState: "none",
   recoveryInvalidated: this.recoveryBaselineExpired || sameTextConflict,
   note: "",
  };
  if (!topic) {
   this.latestPaneSend = record;
   if (record.tracking === "outbox") this.paneSends.set(record.id, record);
   if (this.statusHold === "send") this.setStatus("");
   else if (this.statusSend) { this.statusSend = null; this.renderStatus(); }
  }
  const setOutgoing = (state: Outgoing["state"] | null) => {
   if (!outgoing || this.disposed) return;
   const until = state === "submitted" || state === "unconfirmed" ? Date.now() + CHAT_SEND_FOLLOW_MS : outgoing.until;
   if (staged) { staged(state, until); return; }
   if (!state) {
    if (record.tracking === "outbox") record.tracking = "detached";
    this.paneSends.delete(outgoing.id);
   }
   this.outgoing = state ? this.outgoing.map(o => o.id === outgoing.id ? { ...o, state, until } : o) : this.outgoing.filter(o => o.id !== outgoing.id);
   if (state === "submitted" || state === "unconfirmed") this.sendFollow = { until };
   if (this.mode === "chat") this.drawChat(false);
  };
  if (outgoing && !staged) {
   this.outgoing = [...this.outgoing, outgoing];
   this.drawChat(false);
   if (mode === "full") this.glideChatToLatest(arrivalGlide());
   else { this.chatFollowing = true; this.followChat(); }
  }
  this.sending = true; this.dictation.button.disabled = true; this.send.disabled = true; this.attach.disabled = true; this.prompts.button.disabled = true; this.renderAttachments();
  try {
   // Each Desk's reply as one typed receipt, at its own binding: only the Inbox's is JSON.
   const call = topic
    ? (prompt: string) => this.topicCall(topic, prompt)
    : (prompt: string) => Desk.chatPrompt(this.token, prompt).then(chatReceipt);
   const dispatchPrompt = async () => {
    // The dispatch (rule 3): from here closing the composer doesn't cancel the send.
    this.queuedSend = null;
    // The poll goes fast until the prompt shows up (ChatModel.followSend, ChatView.swift:111-114).
    if (!topic) this.sendFollow = { until: Date.now() + CHAT_SEND_FOLLOW_MS };
    // Rule 3: the send's dispatch puts the text back only when the Desk call rejects (it throws then).
    return send ? await send.dispatch(call) : { sent: true as const, value: await call(text) };
   };
   let outcome: Awaited<ReturnType<typeof dispatchPrompt>>;
   if (topic) {
    // A topic's send writes no terminal and bypasses the per-pane mutation queue completely.
    outcome = await dispatchPrompt();
   } else {
    // Non-topic sends serialize in strict user-action order on the unified per-pane mutation queue
    // with terminal writes and Chat-mode Press Enter. The queue owns advancement and cancellation;
    // receipt rendering, draft cleanup, and transcript refresh run strictly outside the callback.
    const queued = await this.enqueuePaneWrite(async () => {
     if (this.inputFailed) {
      send?.cancel();
      throw new Error(INPUT_FAILED_RECONNECT_NOTE);
     }
     return await dispatchPrompt();
    }, send?.gaveUp);
    if (queued.status === "aborted") {
     if (queued.reason !== null) {
      send?.cancel();
      throw new Error(queued.reason);
     }
     if (!this.disposed) setOutgoing(null);
     return false;
    }
    outcome = queued.value;
   }
   if (!outcome.sent) {
    this.sendFollow = null;
    setOutgoing(null);
    if (outcome.outcome === "refused" && !this.disposed) refuse("Couldn't save the draft; not sent.");
    return false;
   }
   dispatched = true;
   const ownerSend = this.view?.guest === false;
   const result = outcome.value;
   const matched = !topic && record.tracking === "matched";
   // While background verification is running (`result.verifying`), keep the outgoing bubble in
   // the neutral `"unconfirmed"` ("Confirmation pending") state instead of claiming
   // `"Accepted by agent"` before verification confirms submission (#1292).
   if (!matched && (topic || record.tracking === "outbox")) setOutgoing(result.delivery === "submitted" ? "submitted" : "unconfirmed");
   // Only a confirmed owner prompt counts: not a guest's, not a plain-terminal write, not unconfirmed.
   if (result.delivery === "submitted" && ownerSend) recordOwnerSend();
   if (hasAttachments) {
    // The caption leaves its own draft: the field when it still shows that draft, else the store.
    const left = remainingDraft(draft.draft(), text);
    if (!this.disposed && this.draftKey === draftKey) { this.input.value = left; this.input.dispatchEvent(new Event("input")); }
    else this.stored(draft.saveDraft(left));
   }
   if (!topic) {
    record.receipt = result.needsEnter ? "needsEnter" : result.verifying ? "pending" : result.delivery === "submitted" ? "submitted" : "unconfirmed";
    record.note = result.verifying ? "" : result.note ?? (result.delivery === "submitted" ? "" : result.needsEnter ? "Waiting for Enter in terminal" : "Written to the terminal; submission not confirmed. Check Terminal before sending again.");
    let earlyTookFooter = false;
    if (result.verifying && result.verifyID && !this.disposed) {
     const pending = { record, outgoingID: outgoing && !staged ? outgoing.id : null, ownerSend };
     const early = this.earlyPromptOutcomes.get(result.verifyID);
     if (early) {
      this.earlyPromptOutcomes.delete(result.verifyID);
      earlyTookFooter = this.settleVerifyingSend(pending, early);
     } else {
      this.verifyingSends.set(result.verifyID, pending);
     }
    }
    if (!this.disposed && !earlyTookFooter) {
     if (matched) {
      if (this.statusSend === record) { this.statusSend = null; this.renderStatus(); }
     } else if (record.receipt === "needsEnter" || record.receipt === "unconfirmed" || record.note || (record.receipt === "submitted" && record.tracking === "detached" && this.mode === "chat" && !this.plainTerminal)) {
      this.showReceipt(record);
     } else if (!this.statusStays) {
      this.setStatus("");
     }
    }
   } else if (!this.disposed) {
    const deliveryNote = result.note ?? (result.delivery === "submitted" ? "" : "Written to the terminal; submission not confirmed. Check Terminal before sending again.");
    topic.note(deliveryNote);
   }
   if (!this.disposed && this.plainTerminal && result.delivery === "written") this.focusTerminal();
   // Look for the sent prompt immediately rather than waiting on an idle poll timer (GuestPaneView.swift:882-886).
   if (!this.disposed && !topic && this.mode === "chat") void this.refreshChat(this.generation);
  } catch(e) {
   if (dispatched) {
    // The text went out: the failure is this page's (the receipt, the drawing), not the send's.
    console.error("after a send", e);
    if (!this.disposed) this.noteTo(topic, errorText(e));
    return true;
   }
   this.sendFollow = null;
   // A failed send keeps today's error: the text back (rule 3, above) and the reason (spec §1.5).
   setOutgoing(null);
   if (!this.disposed) {
    const message = errorText(e);
    stillWaking = isPaneWakingError(message);
    refuse((this.view?.guest && guestSendFailure(message, this.view.name)) || message);
    // A refused send moves the page to paused at once (failureNote's apply, GuestPaneView.swift:915-917).
    if (this.view?.guest && isGuestPaused(message)) this.applyGuestAvailability("paused");
   }
  }
  finally {
   send?.cancel();
   if (this.queuedSend === send) this.queuedSend = null;
   if (asleep && !dispatched && !this.disposed && this.hibernation.phase === "waking") {
    this.setHibernation(asleep);
    // The wake's own answer says how it ends.
    if (stillWaking) void this.wakeSleepingAgent();
   }
   const blocked = this.composerBlocked;
   this.sending = false; this.dictation.button.disabled = !!this.guestPaused; this.send.disabled = blocked || this.dictation.busy; this.attach.disabled = blocked || this.picking; this.prompts.button.disabled = blocked || this.dictation.busy;
   if (!this.disposed) this.renderAttachments();
  }
  return dispatched;
 }
 /** Reconciles a background submission verification outcome from Go (`PromptSendSettled`)
  *  without hiding real unsubmitted/unverified failures or reverting a prompt already matched
  *  in the live transcript. */
 applyPromptSendSettled(outcome: PromptSendOutcome) {
  if (this.disposed || !outcome.verifyID) return;
  const pending = this.verifyingSends.get(outcome.verifyID);
  if (!pending) {
   this.earlyPromptOutcomes.set(outcome.verifyID, outcome);
   return;
  }
  this.verifyingSends.delete(outcome.verifyID);
  this.settleVerifyingSend(pending, outcome);
 }
 private settleVerifyingSend(
  pending: { record: PaneSendRecord; outgoingID: string | null; ownerSend: boolean },
  outcome: PromptSendOutcome,
 ): boolean {
  if (this.disposed) return false;
  const { record, outgoingID, ownerSend } = pending;
  if (outcome.delivery === "submitted") {
   if (ownerSend) recordOwnerSend();
   if (outgoingID && record.tracking === "outbox") {
    const until = Date.now() + CHAT_SEND_FOLLOW_MS;
    this.outgoing = this.outgoing.map(o => o.id === outgoingID ? { ...o, state: "submitted", until } : o);
    if (this.mode === "chat") this.drawChat(false);
   }
   if (record.tracking !== "matched") {
    record.receipt = "submitted";
    record.note = "";
    // Preserve the footer "Accepted by agent" receipt when a session rollover dropped the
    // outgoing bubble while verification was still running (#1293), only if this send is still
    // the latest send and no explicit statusText (e.g. a newer refusal) is showing (#1307).
    if (record.tracking === "detached" && record === this.latestPaneSend && !this.statusText && this.mode === "chat" && !this.plainTerminal) {
     this.statusSend = record;
     this.renderStatus();
     return true;
    } else if (this.statusSend === record) {
     this.statusSend = null;
     this.renderStatus();
    }
   }
   return false;
  }
  if (record.tracking === "matched") return false;
  record.receipt = outcome.needsEnter ? "needsEnter" : "unconfirmed";
  record.note = outcome.note || (outcome.needsEnter ? "Waiting for Enter in terminal" : "Sent to terminal; agent submission not verified");
  if (outgoingID) {
   const until = Date.now() + CHAT_SEND_FOLLOW_MS;
   this.outgoing = this.outgoing.map(o => o.id === outgoingID ? { ...o, state: "unconfirmed", until } : o);
   if (this.mode === "chat") this.drawChat(false);
  }
  // After a later send, what the footer says is that send's (its refusal or receipt) and stays.
  if (record !== this.latestPaneSend && (this.statusText || this.statusSend && this.statusSend !== record)) return false;
  this.showReceipt(record);
  return true;
 }
 /** The Inbox's send, to the open topic (Desk.topicsSend: agent.topics.send, the composer's files
  *  posted as the Inbox posts them and named in the message): refused, it rejects with herdr's
  *  reason, so the draft and the files stay; else the receipt the send reads, with the topic's
  *  note (a queued message says so; an unconfirmed one asks to check). */
 private async topicCall(topic: TopicComposer, prompt: string): Promise<ComposerReceipt> {
  const reply = await Desk.topicsSend(this.token, topic.topicID, prompt);
  if (reply.delivery === "refused") throw new Error(reply.problem || "The agent refused.");
  return reply.delivery === "sent" ? { delivery: "submitted", note: sendNote(reply.mode) ?? "" }
   : { delivery: "unconfirmed", note: reply.problem || "Couldn't confirm delivery. Check the topic before sending again." };
 }
 async answer(askID: string, option: string, surface: "chat" | "sheet", trigger: string, retrying?: { offersTerminal: boolean }) {
  if (this.answering || this.localAnswers.has(askID)) return;
  const epoch = this.chatEpoch, session = this.chat?.session_id;
  const current = () => !this.disposed && epoch === this.chatEpoch && session === this.chat?.session_id;
  this.answering = true; this.answerProblem = null;
  this.legacyRetrying = retrying ? { askID, option, offersTerminal: retrying.offersTerminal } : null;
  const recoveryToken = this.askRecovery.arm({
   askID,
   surface,
   kind: "submit",
   trigger,
   container: surface === "sheet" ? this.questionSheet : this.transcript,
  });
  try {
   this.drawChat(false);
   try {
    const result = await Desk.chatAnswer(this.token, askID, option);
    if (!current()) return;
    if (result.code === "ask_not_pending") {
     if (this.chat?.pending_ask?.id === askID) this.chat.pending_ask = undefined;
    } else if (result.ownerAnswers) {
     // An older host that keeps answers for the owner: wait for them, as before (ChatView.swift:153-155).
     this.refuseAnswers();
    } else if (result.code) {
     const unsupported = result.code === "ask_unsupported";
     const transientTerminal = result.code === "ask_ui_not_found" || result.code === "selection_mismatch";
     this.answerProblem = {
      askID,
      message: result.code === "selection_mismatch" ? "omp's options changed. Retry or check the question in the Terminal."
       : result.code === "ask_ui_not_found" ? "The question isn't visible in the Terminal right now. Retry or answer in the Terminal."
       : unsupported ? "This question can't be answered from the chat."
       : `Couldn't answer: ${result.message}`,
      offersTerminal: unsupported || transientTerminal,
      retryable: !unsupported,
      ...(unsupported ? {} : { retryOption: option }),
     };
    } else if (result.status === "answered" || result.status === "sent_unconfirmed") {
     this.localAnswers.set(askID, [option]);
    } else {
     this.answerProblem = { askID, message: "Answer sent, not confirmed. Check the terminal before retrying.", offersTerminal: true, retryable: true, retryOption: option };
    }
   } catch {
    if (current()) this.answerProblem = { askID, message: "Couldn't reach the agent. Try again.", offersTerminal: false, retryable: true, retryOption: option };
   }
  } finally {
   this.answering = false;
   this.legacyRetrying = null;
   try {
    if (current()) this.drawChat(false);
    // The answer shows in the transcript now, not at the next poll (ChatModel.answer, ChatView.swift:174).
    if (current() && this.mode === "chat") void this.refreshChat(this.generation);
   } finally {
    this.askRecovery.clear(recoveryToken);
   }
  }
 }
 /** Submit an HTML-form ask's answers (agent.answer_form; `values` lists only the fields that
  *  differ from the agent's recommendation). `sentAnswers` words the draft, shown while herdr
  *  sent the answers but hasn't confirmed them (sent_unconfirmed). */
 async answerForm(askID: string, values: Record<string, FieldValue>, sentAnswers: () => AskFormAnswer[], surface: "chat" | "sheet") {
  if (this.answering || this.localFormAnswers.has(askID)) return;
  const epoch = this.chatEpoch, session = this.chat?.session_id;
  const current = () => !this.disposed && epoch === this.chatEpoch && session === this.chat?.session_id;
  this.answering = true; this.answerProblem = null;
  const recoveryToken = this.askRecovery.arm({
   askID,
   surface,
   kind: "submit",
   trigger: ASK_FOCUS.submit,
   container: surface === "sheet" ? this.questionSheet : this.transcript,
  });
  try {
   this.drawChat(false);
   try {
    const result = await Desk.chatAnswerForm(this.token, askID, values);
    if (!current()) return;
    if (result.code === "ask_not_pending") {
     if (this.chat?.pending_ask?.id === askID) this.chat.pending_ask = undefined;
    } else if (result.ownerAnswers) {
     this.refuseAnswers();
    } else if (result.code) {
     // ask_form_moved: someone is answering in the Terminal; ask_unsupported: controls herdr
     // can't drive. Both hand the form to the Terminal (contract: agent.answer_form errors), as
     // does any answer herdr refuses with "answer in the terminal", plain or in parentheses: a
     // textarea too long, an answer like the placeholder, combined characters (herdr #394
     // form.rs). Transient screen-state problems (ask_ui_not_found, selection_mismatch) keep Retry
     // alongside Answer in Terminal so a temporary overlay or unsettled terminal doesn't trap the
     // user. Other invalid answers stay editable here.
     const handOff = /\(?answer in the terminal\)?\.?$/i.test(result.message ?? "");
     const transientTerminal = result.code === "ask_ui_not_found" || result.code === "selection_mismatch";
     const terminalOnly = result.code === "ask_form_moved" || result.code === "ask_unsupported" || result.code === "ask_form_invalid" && handOff;
     this.answerProblem = {
      askID,
      message: result.code === "ask_form_moved" && !handOff ? "The form changed in the Terminal. Finish it there."
       : result.code === "ask_unsupported" ? "This form can't be answered from the chat."
       : result.code === "ask_ui_not_found" ? "The question isn't visible in the Terminal right now. Retry or answer in the Terminal."
       : result.code === "selection_mismatch" ? "omp's options changed. Retry or check the question in the Terminal."
       : handOff ? `herdr can't answer this from the chat: ${result.message}`
       : `Couldn't send: ${result.message}`,
      offersTerminal: transientTerminal || terminalOnly,
      retryable: !terminalOnly,
     };
    } else if (result.status === "sent_unconfirmed") {
     this.localFormAnswers.set(askID, { answers: sentAnswers(), sent: true });
    } else {
     this.localFormAnswers.set(askID, { answers: result.answers ?? [], sent: false });
    }
   } catch {
    if (current()) this.answerProblem = { askID, message: "Couldn't reach the agent. Try again.", offersTerminal: false, retryable: true };
   }
  } finally {
   this.answering = false;
   try {
    if (current()) this.drawChat(false);
    if (current() && this.mode === "chat") void this.refreshChat(this.generation);
   } finally {
    this.askRecovery.clear(recoveryToken);
   }
  }
 }
 /** Dismiss: close the pending ask as cancelled (agent.dismiss_ask, Esc in omp's dialog;
  *  ChatModel.dismissAsk, herdrup #781). An ask already gone (answered elsewhere, or replaced)
  *  refreshes quietly; any other refusal shows on the card like an answer's. */
 async dismissAsk(askID: string, surface: "chat" | "sheet") {
  if (this.answering || this.localDismissed.has(askID)) return;
  const epoch = this.chatEpoch, session = this.chat?.session_id;
  const current = () => !this.disposed && epoch === this.chatEpoch && session === this.chat?.session_id;
  this.answering = true; this.answerProblem = null;
  const recoveryToken = this.askRecovery.arm({
   askID,
   surface,
   kind: "dismiss",
   trigger: ASK_FOCUS.dismiss,
   container: surface === "sheet" ? this.questionSheet : this.transcript,
  });
  try {
   this.drawChat(false);
   try {
    const result = await Desk.chatDismissAsk(this.token, askID);
    if (!current()) return;
    if (result.code === "ask_not_pending" || result.code === "ask_mismatch") {
     if (this.chat?.pending_ask?.id === askID) this.chat.pending_ask = undefined;
    } else if (result.code) {
     this.answerProblem = { askID, message: `Couldn't dismiss: ${result.message || result.code}`, offersTerminal: false, retryable: false };
    } else if (result.dismissed) {
     this.localDismissed.add(askID); this.formStates.delete(askID);
    } else {
     // herdr answered without saying the ask closed: the card stays as it is.
     this.answerProblem = { askID, message: "Couldn't dismiss: herdr did not confirm it", offersTerminal: false, retryable: false };
    }
   } catch {
    if (current()) this.answerProblem = { askID, message: "Couldn't reach the agent. Try again.", offersTerminal: false, retryable: false };
   }
  } finally {
   this.answering = false;
   try {
    if (current()) this.drawChat(false);
    if (current() && this.mode === "chat") void this.refreshChat(this.generation);
   } finally {
    this.askRecovery.clear(recoveryToken);
   }
  }
 }
}

