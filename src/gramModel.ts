// The Gram screen's decisions, kept free of the DOM so bun tests them. Ported from herdrup
// 9876878: App/GramView.swift (feed entries, the unread rule, search, the states, the sentinel,
// @ list, Send), App/GramCards.swift (GramCardMetrics, GramThumbnails.boxSize, the avatar
// cluster), App/LinkText.swift (linkified), App/ComposerView.swift (the chip's icon), and
// Sources/HerdrKit/ConversationColumnWidth.swift (the column Gram shares with Chat).
import { canSendDraft, type DraftAddress, type GramAgent } from "./gramMention";
import { agentName } from "./gramText";

// MARK: - Feed

export type GramReplyPreviewModel = {
  id: string;
  from: string;
  textExcerpt: string;
  hasFile: boolean;
};

export type GramNotificationModel = {
  status: string;
  target?: string;
  via?: string;
  detail?: string;
  updatedUnixMs: number;
};

export type ReplyTargetMessage = {
  id: string;
  from: string;
  name: string;
  fromAgent: boolean;
  textExcerpt: string;
  hasFile: boolean;
  fileName?: string;
  replyTarget?: string;
};

/** What the feed reads of a message (GramMessage in mygo.ts has all of it). */
export type FeedMessage = {
  id: string;
  fromAgent: boolean;
  from: string;
  to?: string;
  createdUnixMs: number;
  /** The feed the message came from: in the guest's one Gram, its shared agent (guestGramView);
   *  two sources are two senders even with the same name (#697). Absent: the owner's one feed. */
  source?: string;
  replyTo?: string;
  replyPreview?: GramReplyPreviewModel;
  notification?: GramNotificationModel;
  replyTarget?: string;
};

/** One feed row and what draws above it (herdrup `GramFeedEntry`). */
export type FeedEntry<M extends FeedMessage> = {
  message: M;
  /** The day separator above the row: the message's own date. */
  separator: Date | null;
  /** The "N unread" rule above the row. */
  unreadCount: number | null;
  startsGroup: boolean;
  endsGroup: boolean;
};

/** Where the "N unread" rule sits and the count it shows. */
export type UnreadRule = { messageID: string; count: number };

/** How many of the newest messages the feed draws; each arrival at the top shows this many more. */
export const RENDER_WINDOW = 80;

/** Whether two messages (oldest first) belong to one group: the same side and source, and the
 * same agent (theirs) or the same recipient (yours). */
export function sameRun(a: FeedMessage, b: FeedMessage): boolean {
  if (a.fromAgent !== b.fromAgent || (a.source ?? "") !== (b.source ?? "")) return false;
  return a.fromAgent ? a.from === b.from : (a.to ?? null) === (b.to ?? null);
}

function localSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * `rows` (oldest first) with their separators, the unread rule above `rule`'s message and their
 * sender groups. A separator goes above the first row, and above a row on another day than the
 * one before it. A separator, the rule or more than an hour between two rows breaks a group.
 */
export function feedEntries<M extends FeedMessage>(
  rows: readonly M[],
  rule: UnreadRule | null,
  sameDay: (a: Date, b: Date) => boolean = localSameDay,
): FeedEntry<M>[] {
  const markers = rows.map((m, i) => {
    const date = new Date(m.createdUnixMs);
    const prev = i > 0 ? new Date(rows[i - 1]!.createdUnixMs) : null;
    const separates = prev === null || !sameDay(date, prev);
    return { separator: separates ? date : null, unread: rule?.messageID === m.id ? rule.count : null };
  });
  const breaks = (i: number) =>
    markers[i]!.separator !== null || markers[i]!.unread !== null || rows[i]!.createdUnixMs - rows[i - 1]!.createdUnixMs > 3_600_000;
  return rows.map((message, i) => ({
    message,
    separator: markers[i]!.separator,
    unreadCount: markers[i]!.unread,
    startsGroup: i === 0 || breaks(i) || !sameRun(rows[i - 1]!, message),
    endsGroup: i + 1 === rows.length || breaks(i + 1) || !sameRun(message, rows[i + 1]!),
  }));
}

/** The feed's top gap for a row (herdrup `GramFeedRow`): none at the very top, 2 inside a
 * group, 10 between groups and after a marker. The separator gets 16 above it (none on the
 * first row), the rule 12 (none when it is the first thing). */
export function rowGaps(index: number, entry: FeedEntry<FeedMessage>): { separator: number; rule: number; row: number } {
  const afterMarker = entry.separator !== null || entry.unreadCount !== null;
  return {
    separator: index === 0 ? 0 : 16,
    rule: index === 0 && entry.separator === null ? 0 : 12,
    row: index === 0 && !afterMarker ? 0 : entry.startsGroup ? 10 : 2,
  };
}

/** Single-pass newest-first selection: counts matching messages and retains the oldest match
 *  (last in newest-first order) along with its index. */
function selectOldestMatching<T extends Pick<FeedMessage, "id">>(
  messages: readonly T[],
  predicate: (m: T) => boolean,
): { rule: UnreadRule; row: T; index: number } | null {
  let count = 0;
  let oldest: T | null = null;
  let oldestIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (predicate(m)) {
      count++;
      oldest = m;
      oldestIndex = i;
    }
  }
  return oldest ? { rule: { messageID: oldest.id, count }, row: oldest, index: oldestIndex } : null;
}

/** The rule as a visit captures it before anything is marked read: on the oldest unread message,
 * counting the unread ones held. `messages` are newest first. None unread: no rule. */
export function captureUnreadRule(messages: readonly (FeedMessage & { unread: boolean })[]): UnreadRule | null {
  return selectOldestMatching(messages, (m) => m.unread)?.rule ?? null;
}

// MARK: - Auto-read and open scroll target

/** Initial cooldown after a failed mark-read call before the same message is retried. */
export const MARK_READ_RETRY_BASE_MS = 4_000;
/** Maximum exponential backoff cooldown for repeated mark-read failures (prevents spin on dead links). */
export const MARK_READ_RETRY_MAX_MS = 60_000;

export type Rect = { top: number; bottom: number; left: number; right: number };

/** Whether a row's rect intersects the scroller's visible band below the floating header with
 *  positive area on both axes. Rejects hidden or unlaid-out 0x0 elements and zero-area edge
 *  contact. */
export function isRectVisible(row: Rect, viewport: Rect, headerHeight: number): boolean {
  const visibleTop = viewport.top + Math.max(0, headerHeight);
  return (
    viewport.bottom > visibleTop
    && viewport.right > viewport.left
    && row.bottom > row.top
    && row.right > row.left
    && row.bottom > visibleTop
    && row.top < viewport.bottom
    && row.right > viewport.left
    && row.left < viewport.right
  );
}

/** Per-message in-flight guard and exponential retry-backoff for automatic `gramMarkRead` calls.
 *  Prevents duplicate concurrent calls and dead-connection spin while ensuring transiently failed
 *  visible messages are retried on subsequent snapshots, polls, or scrolls once cooldown elapses. */
export class GramMarkReadScheduler {
  private epoch = 0;
  private readonly inFlight = new Set<string>();
  private readonly backoff = new Map<string, { attempts: number; retryAt: number }>();

  constructor(
    private readonly baseMs = MARK_READ_RETRY_BASE_MS,
    private readonly maxMs = MARK_READ_RETRY_MAX_MS,
  ) {}

  /** Claims `id` for a mark-read call if not already in flight and past any failure cooldown.
   *  Returns the session epoch token to pass to `finish`, or null when skipped. */
  begin(id: string, now = Date.now()): number | null {
    if (this.inFlight.has(id)) return null;
    const entry = this.backoff.get(id);
    if (entry && now < entry.retryAt) return null;
    this.inFlight.add(id);
    return this.epoch;
  }

  /** Records the outcome of a claimed mark-read call. Completions from before `reset()` are
   *  ignored so an old connection's failure cannot poison the new one. */
  finish(id: string, token: number, ok: boolean, now = Date.now()): void {
    if (token !== this.epoch) return;
    this.inFlight.delete(id);
    if (ok) {
      this.backoff.delete(id);
      return;
    }
    const attempts = (this.backoff.get(id)?.attempts ?? 0) + 1;
    const delay = Math.min(this.baseMs * 2 ** (attempts - 1), this.maxMs);
    this.backoff.set(id, { attempts, retryAt: now + delay });
  }

  /** Drops backoff state for messages that are no longer unread. */
  prune(unreadIDs: ReadonlySet<string>): void {
    for (const id of this.backoff.keys()) {
      if (!unreadIDs.has(id)) this.backoff.delete(id);
    }
  }

  /** Clears failure cooldowns (e.g. tab return, visibility restore, manual refresh) without
   *  disturbing already in-flight requests. */
  clearBackoff(): void {
    this.backoff.clear();
  }

  /** Full reset on connection or account switch; invalidates stale in-flight completions. */
  reset(): void {
    this.epoch++;
    this.inFlight.clear();
    this.backoff.clear();
  }
}

const FEED_SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const SPACE_CONSUMED_TAGS = new Set(["BUTTON", "SUMMARY", "INPUT", "TEXTAREA", "SELECT"]);
const NAV_CONSUMED_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

type KeyTargetNode = {
  tagName?: string;
  parentElement?: KeyTargetNode | null;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
};

/** Whether a keydown inside the Gram scroller is deliberate feed-scroll input rather than a key
 *  activating or editing a native descendant control (e.g. Space on Copy code). Custom controls
 *  should call preventDefault() for keys they handle. */
export function isFeedScrollKey(
  e: { key: string; defaultPrevented?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; target: unknown },
  scroller: unknown,
): boolean {
  if (!FEED_SCROLL_KEYS.has(e.key)) return false;
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return false;
  let node = (e.target && typeof e.target === "object" ? e.target : null) as KeyTargetNode | null;
  while (node && node !== scroller) {
    const editableAttr = node.getAttribute?.("contenteditable");
    if (
      node.isContentEditable === true
      || editableAttr === ""
      || editableAttr === "true"
      || editableAttr === "plaintext-only"
    ) {
      return false;
    }
    const tag = node.tagName ? node.tagName.toUpperCase() : "";
    if (e.key === " ") {
      if (SPACE_CONSUMED_TAGS.has(tag)) return false;
    } else if (NAV_CONSUMED_TAGS.has(tag)) {
      return false;
    }
    node = node.parentElement ?? null;
  }
  return true;
}

/** One in-scope Gram lane tracked during inbox opening (the owner's single inbox, or each
 *  in-scope shared grant in guest Gram). `unreadIDs` comes from the unmerged lane so rows hidden
 *  behind a multi-grant paging floor are still captured as opening unread through settlement. */
export type OpeningLane = {
  id: string;
  phase: string;
  headSeq: number;
  unreadIDs: readonly string[];
};

export type OpeningMessage = Pick<FeedMessage, "id" | "createdUnixMs" | "source"> & { unread: boolean };

export type OpeningDecision = {
  landTargetID: string | null;
  /** Accumulated opening unread rule while active, or undefined when opening was not active. */
  unreadRule: UnreadRule | null | undefined;
  /** True when this evaluation finished waiting on all in-scope opening lanes. */
  settled: boolean;
  /** In-scope unread message IDs present in `visible` from lanes that already settled earlier. */
  settledLiveIDs: ReadonlySet<string>;
};

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

/** Fail-safe opening state machine for landing on the oldest unread message across delayed head
 *  loads, late background badges, and staggered multi-grant guest feeds. Stays active until every
 *  in-scope lane's opening head attempt has completed or the user explicitly cancels (scroll, hide,
 *  Saved, search); past the heads it stays active while a captured opening row that is still
 *  unread is hidden from `visible` (behind a paging floor), so the older page that reveals it moves
 *  the divider and the landing to it. Each lane's opening unread contribution is captured from the
 *  unmerged lane through settlement; subsequent unread arrivals on an already-settled lane are
 *  reported in `settledLiveIDs` instead of inflating the opening divider. */
export class GramOpeningTracker {
  private active = false;
  private baseline = new Map<string, number>();
  private settledLanes = new Set<string>();
  private openingUnreadIDs = new Set<string>();
  private landedTargetID: string | null = null;
  private landedTargetCreatedUnixMs: number | null = null;

  isActive(): boolean {
    return this.active;
  }

  /** Arms opening with the visit's headSeq baseline map (each known lane waits for
   *  `lane.headSeq > base`; a lane absent from the map waits for `lane.headSeq > 0`). */
  arm(baseline: ReadonlyMap<string, number>): void {
    this.active = true;
    this.baseline = new Map(baseline);
    this.settledLanes.clear();
    this.openingUnreadIDs.clear();
    this.landedTargetID = null;
    this.landedTargetCreatedUnixMs = null;
  }

  cancel(): void {
    this.active = false;
  }

  lanePending(lane: OpeningLane): boolean {
    if (lane.phase === "unavailable") return false;
    if (lane.phase === "loading" || lane.phase === "idle") return true;
    const base = this.baseline.get(lane.id);
    if (base !== undefined) return lane.headSeq <= base;
    return lane.headSeq === 0;
  }

  evaluate(
    lanes: readonly OpeningLane[],
    visible: readonly OpeningMessage[],
  ): OpeningDecision {
    if (!this.active) {
      return { landTargetID: null, unreadRule: undefined, settled: false, settledLiveIDs: EMPTY_ID_SET };
    }
    // Raw lanes are the single source of opening unread membership (survives multi-grant paging floors).
    for (const lane of lanes) {
      if (!this.settledLanes.has(lane.id)) {
        for (const id of lane.unreadIDs) this.openingUnreadIDs.add(id);
      }
    }
    let settledLiveIDs: Set<string> | null = null;
    const selected = selectOldestMatching(visible, (m) => {
      if (this.openingUnreadIDs.has(m.id)) return true;
      if (m.unread && this.settledLanes.has(m.source ?? "")) {
        (settledLiveIDs ??= new Set()).add(m.id);
      }
      return false;
    });
    const combinedRule = selected?.rule ?? null;
    const oldestTargetID = combinedRule?.messageID ?? null;
    let shouldLand = false;
    if (selected !== null && oldestTargetID !== null && oldestTargetID !== this.landedTargetID) {
      if (this.landedTargetID === null) {
        shouldLand = true;
      } else {
        const landedIdx = visible.findIndex((m) => m.id === this.landedTargetID);
        if (landedIdx >= 0) {
          // `visible` is newest-first: a higher index is strictly older in the feed.
          shouldLand = selected.index > landedIdx;
        } else if (this.landedTargetCreatedUnixMs !== null) {
          shouldLand = selected.row.createdUnixMs < this.landedTargetCreatedUnixMs;
        } else {
          shouldLand = true;
        }
      }
    }
    if (shouldLand && selected !== null) {
      this.landedTargetID = selected.row.id;
      this.landedTargetCreatedUnixMs = selected.row.createdUnixMs;
    }
    let anyPending = lanes.length === 0;
    for (const lane of lanes) {
      if (this.lanePending(lane)) {
        anyPending = true;
      } else {
        this.settledLanes.add(lane.id);
      }
    }
    if (!anyPending && !this.hidesOpeningUnread(lanes, visible)) {
      this.active = false;
    }
    return {
      landTargetID: shouldLand ? oldestTargetID : null,
      unreadRule: combinedRule,
      settled: !anyPending,
      settledLiveIDs: settledLiveIDs ?? EMPTY_ID_SET,
    };
  }

  /** A captured opening row its lane still reports unread is not in `visible`. */
  private hidesOpeningUnread(lanes: readonly OpeningLane[], visible: readonly OpeningMessage[]): boolean {
    let shown: Set<string> | null = null;
    for (const lane of lanes) {
      for (const id of lane.unreadIDs) {
        if (!this.openingUnreadIDs.has(id)) continue;
        shown ??= new Set(visible.map((m) => m.id));
        if (!shown.has(id)) return true;
      }
    }
    return false;
  }
}

/** Which row the feed opens at when landing (`!landed`): the oldest currently-unread message in
 *  `visible` (newest first) when no search is active, else null (land at the bottom). */
export function openScrollTarget(
  visible: readonly (FeedMessage & { unread: boolean })[],
  search: string,
): string | null {
  if (search !== "") return null;
  return captureUnreadRule(visible)?.messageID ?? null;
}

/** Render limit needed so `targetID` (if present in newest-first `visible`) is inside
 *  `drawnWindow(visible, limit)`. Never shrinks `currentLimit`. */
export function renderLimitForTarget(
  visible: readonly { id: string }[],
  currentLimit: number,
  targetID: string | null,
): number {
  if (!targetID) return currentLimit;
  const index = visible.findIndex((m) => m.id === targetID);
  if (index < 0 || index < currentLimit) return currentLimit;
  return index + 1;
}

/** ScrollTop that places `targetTop` below the floating header by `topMargin`, clamped to
 *  `[0, maxScrollTop]` so a short remaining tail lands cleanly at the bottom. */
export function openScrollTop(o: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  viewportTop: number;
  headerHeight: number;
  targetTop: number;
  topMargin: number;
}): number {
  const maxScrollTop = Math.max(0, o.scrollHeight - o.clientHeight);
  const visibleTop = o.viewportTop + Math.max(0, o.headerHeight) + Math.max(0, o.topMargin);
  const desired = o.scrollTop + (o.targetTop - visibleTop);
  return Math.max(0, Math.min(maxScrollTop, desired));
}

/** The newest `limit` of `messages` (newest first), oldest first, as the feed draws them. */
export function drawnWindow<M>(messages: readonly M[], limit: number): M[] {
  return messages.slice(0, limit).reverse();
}

function contains(haystack: string | undefined, needle: string): boolean {
  return (haystack ?? "").toLocaleLowerCase().includes(needle);
}

/** The inbox after the search: the text, the sender (routing and display name), the recipient
 * and the file's name match, ignoring case. An empty search shows everything. */
export function filterMessages<
  M extends { text: string; from: string; senderName: string; to?: string; file?: { name: string }; expiredFile?: { name: string } },
>(messages: readonly M[], search: string): M[] {
  if (search === "") return [...messages];
  const q = search.toLocaleLowerCase();
  return messages.filter(
    (m) =>
      contains(m.text, q) ||
      contains(m.from, q) ||
      contains(m.senderName, q) ||
      contains(m.to, q) ||
      contains((m.file ?? m.expiredFile)?.name, q),
  );
}

/** The saved list after the search: a saved copy has no recipient, so sender, text and file name. */
export function filterSaved<S extends { text: string; from: string; file?: { name: string }; expiredFile?: { name: string } }>(
  saved: readonly S[],
  search: string,
): S[] {
  if (search === "") return [...saved];
  const q = search.toLocaleLowerCase();
  return saved.filter((s) => contains(s.text, q) || contains(s.from, q) || contains((s.file ?? s.expiredFile)?.name, q));
}

// MARK: - States

/** What the inbox shows (herdrup `inboxContent`). */
export type InboxView =
  | { kind: "loading" }
  | { kind: "unavailable"; text: string }
  | { kind: "empty" }
  | { kind: "noMatches"; hasOlder: boolean; loadedCount: number }
  | { kind: "feed" };

export function inboxView(s: {
  phase: string;
  unavailable?: string;
  messageCount: number;
  visibleCount: number;
  search: string;
  showsSetupCard: boolean;
  hasMore: boolean;
}): InboxView {
  if (s.phase === "loading" || s.phase === "idle") return { kind: "loading" };
  if (s.phase === "unavailable") return { kind: "unavailable", text: s.unavailable ?? "" };
  if (s.messageCount === 0 && !s.showsSetupCard) return { kind: "empty" };
  if (s.search !== "" && s.messageCount > 0 && s.visibleCount === 0) {
    return { kind: "noMatches", hasOlder: s.hasMore, loadedCount: s.messageCount };
  }
  return { kind: "feed" };
}

/** What the Saved list shows. Saved is local and complete, so "No matches" has nothing older. */
export function savedView(savedCount: number, visibleCount: number): "empty" | "noMatches" | "feed" {
  if (savedCount === 0) return "empty";
  return visibleCount === 0 ? "noMatches" : "feed";
}

/** The "set up gram" card shows until an agent has written in the loaded window or it is dismissed. */
export function showsSetupCard(dismissed: boolean, messages: readonly { fromAgent: boolean }[]): boolean {
  return !dismissed && !messages.some((m) => m.fromAgent);
}

/** The feed's top sentinel: shown while older messages are held above the window or on herdr. */
export function showsSentinel(visibleCount: number, renderLimit: number, hasMore: boolean): boolean {
  return visibleCount > renderLimit || hasMore;
}

/** The sentinel's line (herdrup `inboxSentinel`). `spinner` draws the small progress view before it,
 * `retry` the arrow.clockwise of a failure, `arrow` the arrow.up of a search; `tappable` when a
 * tap does something. */
export function sentinelLine(s: {
  pageError: string | null;
  searching: boolean;
  searchingOlder: boolean;
  searchedWithoutMatch: number | null;
}): { text: string; icon: "spinner" | "retry" | "arrow"; tappable: boolean } {
  if (s.pageError !== null) return { text: `${s.pageError} Tap to retry.`, icon: "retry", tappable: true };
  if (s.searching && !s.searchingOlder) {
    return {
      text:
        s.searchedWithoutMatch !== null
          ? `No older matches in ${s.searchedWithoutMatch} messages. Tap or scroll up to search further`
          : "Tap or scroll up to search older messages",
      icon: "arrow",
      tappable: true,
    };
  }
  return { text: s.searching ? "Searching older messages…" : "Loading older messages…", icon: "spinner", tappable: false };
}

/** The "No matches" state's lines. */
export function noMatchesText(
  hasOlder: boolean,
  loadedCount: number,
  search: string,
  pageError: string | null,
): { title: string; body: string; offersOlder: boolean } {
  if (!hasOlder) return { title: "No matches", body: `Nothing in this list matches “${search}”.`, offersOlder: false };
  return {
    title: "No matches in recent messages",
    body:
      pageError !== null
        ? `${pageError} Nothing in the ${loadedCount} loaded matches “${search}”.`
        : `Nothing in the ${loadedCount} most recent messages matches “${search}”.`,
    offersOlder: true,
  };
}

/** At most this many older pages are fetched per arrival while searching (`searchPagesPerArrival`). */
export const SEARCH_PAGES_PER_ARRIVAL = 5;

// MARK: - Cards

/** An image card's size cap on iPad/Mac. */
export const IMAGE_CARD = { width: 440, height: 236 } as const;

/** The image card's box: the cap while the picture is unknown, then the picture's shape clamped
 * to 3:4 … 4:1, as large as fits the cap (herdrup `GramThumbnails.boxSize`). */
export function imageBox(
  picture: { width: number; height: number } | null,
  cap: { width: number; height: number } = IMAGE_CARD,
): { width: number; height: number } {
  if (!picture || picture.width <= 0 || picture.height <= 0) return { width: cap.width, height: cap.height };
  const aspect = Math.min(Math.max(picture.width / picture.height, 3 / 4), 4);
  const width = Math.min(cap.width, cap.height * aspect);
  return { width, height: width / aspect };
}

/** A staged file's chip with the latest upload event for it (sent at most once a percent,
 * between snapshots): the event's share and label while its state is the chip's. */
export function mergeChip<C extends { path: string; state: string; fraction: number; label: string }>(
  chip: C,
  event: { path: string; state: string; fraction: number; label: string } | undefined,
): C {
  if (!event || event.path !== chip.path || event.state !== chip.state) return chip;
  return { ...chip, fraction: event.fraction, label: event.label };
}

/**
 * The file's kind as Files names it (herdrup asks UTType for `localizedDescription`), from the
 * extension, else the mime type's family. A desktop has no UTType: this is the macOS wording of
 * the common types, and "" for the rest, which leaves the size alone on the card.
 */
export function fileKind(name: string, mime: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const known = FILE_KINDS[ext];
  if (known) return known;
  const family = mime.split("/")[0];
  if (family === "image") return "Image";
  if (family === "video") return "Movie";
  if (family === "audio") return "Audio";
  return mime.startsWith("text/") ? "Text" : "";
}

const FILE_KINDS: Record<string, string> = {
  png: "PNG image",
  jpg: "JPEG image",
  jpeg: "JPEG image",
  gif: "GIF image",
  heic: "HEIF image",
  webp: "WebP image",
  svg: "SVG image",
  tiff: "TIFF image",
  pdf: "PDF document",
  // iOS's UTType wording, as the accepted gram references draw reference-handoff.txt.
  txt: "text",
  md: "Markdown document",
  csv: "comma-separated values",
  json: "JSON",
  html: "HTML text",
  xml: "XML text",
  log: "Log File",
  zip: "ZIP archive",
  gz: "gzip compressed archive",
  tgz: "gzip compressed archive",
  tar: "tar archive",
  mov: "QuickTime movie",
  mp4: "MPEG-4 movie",
  mp3: "MP3 audio",
  wav: "Waveform audio",
  go: "Go source",
  ts: "TypeScript source",
  js: "JavaScript script",
  py: "Python script",
  sh: "Shell script",
  swift: "Swift source",
  rs: "Rust source",
  yaml: "YAML",
  yml: "YAML",
};

/** `text` cut in the middle with "…" to fit `max` as `measure` measures it (SwiftUI's
 * `.truncationMode(.middle)`): as many characters as fit, the extra one before the cut. */
export function middleTruncate(text: string, max: number, measure: (s: string) => number): string {
  if (measure(text) <= max) return text;
  const chars = [...text];
  const cut = (keep: number) => chars.slice(0, Math.ceil(keep / 2)).join("") + "…" + chars.slice(chars.length - Math.floor(keep / 2)).join("");
  let lo = 0;
  let hi = chars.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(cut(mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

/** Whether the composer leaves its one row for the stacked layout (`AdaptiveComposer.expanded`):
 * a file is attached, or the text needs more than one line beside the buttons. Once wrapped it
 * stays wrapped until the text fits 16 pt narrower, so typing at the edge cannot flicker. */
export function composerExpanded(hasAttachments: boolean, linesAt: (width: number) => number, inlineWidth: number, wrapped: boolean): boolean {
  return hasAttachments || linesAt(wrapped ? inlineWidth - 16 : inlineWidth) > 1;
}

/** A card must stay on screen this long before its preview is fetched, so a fling only passes it. */
export const IMAGE_PREVIEW_DELAY_MS = 250;

/** The document icon's label: up to four letters of the extension, upper-cased. */
export function documentLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toUpperCase().slice(0, 4);
}

/** The bubble tail shows only on a group's last message, on a part that ends in text: never on
 * a picture, a bare file card or a text + file card. */
export function showsTail(s: { endsGroup: boolean; hasText: boolean; hasCard: boolean; hasImage: boolean }): boolean {
  return s.endsGroup && s.hasText && !s.hasCard && !s.hasImage;
}

/** The message's context menu, in herdrup's order. Saved copies have no Reply, Save or Delete. */
export function menuItems(s: {
  hasFile: boolean;
  hasText: boolean;
  saved: boolean;
  savedCopy: boolean;
  canReply?: boolean;
  pending?: boolean;
}): string[] {
  const items: string[] = [];
  if (s.canReply && !s.savedCopy && !s.pending) items.push("Reply");
  if (s.hasFile) items.push("Save to Files");
  if (s.hasText) items.push("Copy");
  if (!s.savedCopy) items.push(s.saved ? "Unsave" : "Save", "Delete");
  return items;
}

const REPLY_EXCERPT_LIMIT = 120;

/** Collapses text to a single-line truncated snippet for reply banners and quote previews. */
export function replySnippet(text: string, attachmentPreview?: string, hasFile?: boolean): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed !== "") {
    const chars = [...collapsed];
    return chars.length > REPLY_EXCERPT_LIMIT ? chars.slice(0, REPLY_EXCERPT_LIMIT - 1).join("") + "…" : collapsed;
  }
  const att = attachmentPreview?.trim() ?? "";
  if (att !== "") return att;
  return hasFile ? "Attachment" : "";
}

/** Builds composer reply state from a feed message. */
export function replyTargetFromMessage(m: {
  id: string;
  from: string;
  name: string;
  fromAgent: boolean;
  text: string;
  attachmentPreview?: string;
  file?: { name: string };
  expiredFile?: { name: string };
  replyTarget?: string;
}): ReplyTargetMessage {
  const hasFile = !!m.file || !!m.expiredFile;
  const fileName = m.file?.name ?? m.expiredFile?.name;
  return {
    id: m.id,
    from: m.from,
    name: m.fromAgent ? m.name : "You",
    fromAgent: m.fromAgent,
    textExcerpt: replySnippet(m.text, m.attachmentPreview ?? fileName, hasFile),
    hasFile,
    ...(fileName ? { fileName } : {}),
    ...(m.replyTarget ? { replyTarget: m.replyTarget } : {}),
  };
}

export type ReplyBannerMeta = {
  heading: string;
  targetBadge: string | null;
  snippet: string;
};

/** Display metadata for the composer reply banner above the input.
 *  An explicit `@recipient` in the draft takes precedence over the parent-derived route.
 *  Absent `replyTarget` means no known live pane (not that delivery is disabled: herdr can
 *  still deliver via Gitmoot inbox for a fleet role), so we never claim "offline / won't notify". */
export function replyBannerMeta(target: ReplyTargetMessage, explicitRecipient?: string | null): ReplyBannerMeta {
  const fromLabel = target.fromAgent ? (target.from || target.name) : "You";
  const explicit = explicitRecipient?.trim() ?? "";
  let targetBadge: string | null = null;
  if (explicit !== "") {
    targetBadge = explicit;
  } else if (target.fromAgent && target.replyTarget && target.replyTarget !== target.from) {
    targetBadge = target.replyTarget;
  }
  const snippet = target.textExcerpt || target.fileName || (target.hasFile ? "Attachment" : "");
  return { heading: `Replying to ${fromLabel}`, targetBadge, snippet };
}

export type ResolvedReplyPreview = {
  id: string;
  from: string;
  textExcerpt: string;
  hasFile: boolean;
};

export type ReplyPreviewSource = {
  id: string;
  from: string;
  name?: string;
  fromAgent: boolean;
  text: string;
  attachmentPreview?: string;
  file?: { name: string };
  expiredFile?: { name: string };
};

/** Resolves a message's quoted reply preview from wire `replyPreview` or a matching message in `feed`. */
export function resolveReplyPreview(
  m: { replyTo?: string; replyPreview?: GramReplyPreviewModel },
  feed: ReadonlyMap<string, ReplyPreviewSource>,
): ResolvedReplyPreview | null {
  if (m.replyPreview) {
    const from = m.replyPreview.from === "owner" ? "You" : m.replyPreview.from;
    return {
      id: m.replyPreview.id,
      from,
      textExcerpt: replySnippet(m.replyPreview.textExcerpt, undefined, m.replyPreview.hasFile),
      hasFile: m.replyPreview.hasFile,
    };
  }
  if (!m.replyTo) return null;
  const ref = feed.get(m.replyTo);
  if (ref) {
    const hasFile = !!ref.file || !!ref.expiredFile;
    return {
      id: ref.id,
      from: ref.fromAgent ? (ref.from || ref.name || "") : "You",
      textExcerpt: replySnippet(ref.text, ref.attachmentPreview ?? ref.file?.name ?? ref.expiredFile?.name, hasFile),
      hasFile,
    };
  }
  return { id: m.replyTo, from: "", textExcerpt: "Original message", hasFile: false };
}

export type EffectiveDestination =
  | { kind: "queue" }
  | { kind: "agent"; agent: GramAgent }
  | { kind: "reply"; effectiveTo: string | null }
  | { kind: "invalid" };

/** Routing name when an explicit recipient overrides the reply target or shared queue. */
export function explicitDestinationTo(dest: EffectiveDestination): string | null {
  return dest.kind === "agent" ? dest.agent.from : null;
}

/** Effective routing name for display and "Write to" selection checks. */
export function effectiveDestinationTo(dest: EffectiveDestination): string | null {
  if (dest.kind === "agent") return dest.agent.from;
  if (dest.kind === "reply") return dest.effectiveTo;
  return null;
}

/** Single source of truth for where the owner's Gram composer will deliver:
 *  used by the reply banner, the "Write to" sheet checkmark, and the send payload. */
export function effectiveDestination(
  address: DraftAddress,
  pickedAgent: GramAgent | null,
  replyTarget: ReplyTargetMessage | null,
): EffectiveDestination {
  switch (address.route.kind) {
    case "ambiguous":
    case "unknown":
      return { kind: "invalid" };
    case "agent":
      return { kind: "agent", agent: address.route.agent };
    case "queue": {
      if (replyTarget !== null && pickedAgent !== null) {
        return { kind: "agent", agent: pickedAgent };
      }
      if (replyTarget !== null) {
        const effectiveTo = replyTarget.fromAgent ? (replyTarget.replyTarget || replyTarget.from || null) : null;
        return { kind: "reply", effectiveTo };
      }
      return { kind: "queue" };
    }
  }
}

/** Whether the "Write to" sheet row for `agent` (null for Shared queue) matches the composer's
 *  effective destination. */
export function isDestinationSelected(dest: EffectiveDestination, agent: GramAgent | null): boolean {
  if (agent === null) return dest.kind === "queue";
  const effectiveTo = effectiveDestinationTo(dest);
  return effectiveTo !== null && effectiveTo === agent.from;
}

export type StatusDotTone = "pending" | "delivered" | "warning" | "grabbed";

export type NotificationStatusDisplay = {
  claim?: { verb: string; rest?: string };
  notification?: string;
  dotTone?: StatusDotTone;
};

type DescribedStandalone = { label: string; dotTone?: StatusDotTone };
type DescribedClaimed = { label: string | null; dotTone?: StatusDotTone };

function describeNotification(notification: GramNotificationModel, mode: "standalone"): DescribedStandalone;
function describeNotification(notification: GramNotificationModel, mode: "claimed"): DescribedClaimed;
function describeNotification(
  notification: GramNotificationModel,
  mode: "standalone" | "claimed",
): DescribedStandalone | DescribedClaimed {
  const target = notification.target?.trim() ?? "";
  const saved = (detail: string | null, dotTone?: StatusDotTone) => ({
    label: mode === "standalone" ? (detail ? `Saved · ${detail}` : "Saved") : detail,
    ...(dotTone ? { dotTone } : {}),
  });
  switch (notification.status) {
    case "pending":
      return { label: target ? `Notifying ${target}…` : "Notifying…", dotTone: "pending" };
    case "delivered_inbox":
      return { label: target ? `Notified ${target} via inbox` : "Notified via inbox", dotTone: "delivered" };
    case "delivered_prompt":
      return { label: target ? `Notified ${target} in terminal` : "Notified in terminal", dotTone: "delivered" };
    case "agent_blocked":
      return saved(target ? `${target} blocked on dialog` : "agent blocked on dialog", "warning");
    case "agent_offline":
      return saved(target ? `${target} offline` : "agent offline");
    case "no_target":
      return saved("not from a live agent");
    case "failed":
      return saved("notification failed", "warning");
    default:
      return saved(null);
  }
}

/** Human-readable delivery / notification status line for owner-sent messages.
 *  Returns one structured claim prefix and/or notification label so the view renders
 *  each piece once with status colour reserved for the optional indicator dot. */
export function formatNotificationStatus(
  notification: GramNotificationModel | undefined,
  fallbackVerb?: string,
  fallbackRest?: string,
  grabbedBy?: string,
): NotificationStatusDisplay | null {
  const claimed = grabbedBy?.trim() ?? "";
  if (claimed !== "") {
    const claimVerb = fallbackVerb || "Grabbed";
    const claimRest = fallbackRest || `by ${agentName(claimed)}`;
    const described = notification ? describeNotification(notification, "claimed") : null;
    return {
      claim: { verb: claimVerb, rest: claimRest },
      ...(described?.label ? { notification: described.label } : {}),
      dotTone: "grabbed",
    };
  }
  if (notification) {
    const described = describeNotification(notification, "standalone");
    return {
      notification: described.label,
      ...(described.dotTone ? { dotTone: described.dotTone } : {}),
    };
  }
  if (!fallbackVerb) return null;
  return {
    claim: { verb: fallbackVerb, ...(fallbackRest ? { rest: fallbackRest } : {}) },
  };
}

// MARK: - Avatars and the sidebar

/** The first routing name of each distinct bare name, in order, at most `limit`. */
export function distinctAgentNames(names: readonly string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    const bare = agentName(name);
    if (seen.has(bare)) continue;
    seen.add(bare);
    out.push(name);
    if (out.length === limit) break;
  }
  return out;
}

/** The header cluster's avatars: the most recent sender 38 pt at (20, 2), the next two 26 pt at
 * x 0 and 52, y 16, in a 78 x 48 box. `names` are agents' routing names, newest first. */
export function clusterPlaces(names: readonly string[]): { name: string; size: number; x: number; y: number }[] {
  const shown = distinctAgentNames(names, 3);
  const out: { name: string; size: number; x: number; y: number }[] = [];
  if (shown.length > 1) out.push({ name: shown[1]!, size: 26, x: 0, y: 16 });
  if (shown.length > 2) out.push({ name: shown[2]!, size: 26, x: 52, y: 16 });
  if (shown[0] !== undefined) out.push({ name: shown[0], size: 38, x: 20, y: 2 });
  return out;
}

/** The Gram row's faces: the two most recent distinct agents that wrote, by bare name. */
export function recentAgentSenders(messages: readonly { fromAgent: boolean; name: string }[]): string[] {
  const names: string[] = [];
  for (const m of messages) {
    if (!m.fromAgent) continue;
    if (!names.includes(m.name)) names.push(m.name);
    if (names.length === 2) break;
  }
  return names;
}

// MARK: - Composer

/** Every agent matching the "@" being typed, names starting with the query first, then names
 * containing it; every agent for a bare "@". */
export function mentionMatches(agents: readonly GramAgent[], query: string): GramAgent[] {
  const q = query.toLowerCase();
  if (q === "") return [...agents];
  const starting = agents.filter((a) => a.name.toLowerCase().startsWith(q));
  const containing = agents.filter((a) => !a.name.toLowerCase().startsWith(q) && a.name.toLowerCase().includes(q));
  return [...starting, ...containing];
}

/** An agent's title in the @ list and the sheet: with its machine when another agent shares the
 * name ("clientloop · hetzner-1", or "· this device"); `machineLine` is the line under it. */
export function agentTitle(agent: GramAgent, shared: ReadonlySet<string>): { title: string; machineLine: string | null } {
  if (shared.has(agent.name.toLowerCase())) {
    return { title: `${agent.name} · ${agent.machine ?? "this device"}`, machineLine: null };
  }
  return { title: agent.name, machineLine: agent.machine };
}

/** Whether Send may fire: the route allows it and there is something to say, and no send or
 * file pick is in flight. */
export function canSend(address: DraftAddress, attachments: number, sending: boolean, picking: boolean): boolean {
  return !sending && !picking && canSendDraft(address, attachments > 0);
}

/** The hint above the card shows only while the @ list is closed. */
export function shownHint(hint: string | null, listOpen: boolean): string | null {
  return listOpen ? null : hint;
}

/** A chip's icon glyph (ComposerAttachmentChip): check once uploaded or sent, alert on failure,
 * else a photo or a file. */
export function chipGlyph(c: { state: string; failed: boolean; isImage: boolean }): "check" | "alert" | "photo" | "file" {
  if (c.state === "sent" || c.state === "uploaded") return "check";
  if (c.failed) return "alert";
  return c.isImage ? "photo" : "file";
}

/** A chip's ring: a share while uploading with a known size, spinning while sending or an upload
 * has no size; none otherwise. */
export function chipRing(c: { determinate: boolean; indeterminate: boolean; fraction: number }): number | "spin" | null {
  if (c.determinate) return c.fraction;
  return c.indeterminate ? "spin" : null;
}

/** Where the caret goes after the draft changes from `before` to `after` by a pick: the same
 * distance from the end, as herdrup's field keeps it. */
export function caretAfter(before: string, caret: number, after: string): number {
  return Math.max(0, Math.min(after.length, after.length - (before.length - caret)));
}

// MARK: - Column width (HerdrKit ConversationColumnWidth)

// minimum: the narrowest where the conversation has room for it. travel: how far a narrower
// conversation can still be narrowed (#658: under 560 every drag snapped back to the whole
// width). narrowest: the narrowest column there is; a conversation that cannot lose travel and
// keep it shows whole, without handles, as on a phone.
export const COLUMN = { minimum: 560, travel: 200, narrowest: 320, readable: 720, wide: 1000, full: 100_000, snapDistance: 12 } as const;

type Snap = "Readable" | "Wide" | "Full";

export function sanitizedWidth(stored: number): number {
  if (!Number.isFinite(stored) || stored <= 0) return COLUMN.wide;
  return Math.min(COLUMN.full, Math.max(COLUMN.narrowest, stored));
}

/** The narrowest the column goes in a conversation `available` wide: 560, or `available`
 * less 200 where that would leave less than 200 to narrow by. */
export function minimumWidth(available: number): number {
  return Math.max(0, Math.min(COLUMN.minimum, available - COLUMN.travel));
}

/** Whether a conversation `available` wide shows the resize handles: at least 520. */
export function isResizable(available: number): boolean {
  return available >= COLUMN.narrowest + COLUMN.travel;
}

/** The width drawn: the chosen one held to this conversation's minimum and room; all of the
 * room where the conversation is too narrow to resize. Never written back. */
export function displayedWidth(stored: number, available: number): number {
  if (!isResizable(available)) return Math.max(0, available);
  return clampedWidth(sanitizedWidth(stored), available);
}

function clampedWidth(width: number, available: number): number {
  return Math.min(Math.max(0, available), Math.max(minimumWidth(available), width));
}

function snapPoints(available: number): { width: number; snap: Snap }[] {
  const points: { width: number; snap: Snap }[] = [];
  if (COLUMN.readable <= available) points.push({ width: COLUMN.readable, snap: "Readable" });
  if (COLUMN.wide <= available) points.push({ width: COLUMN.wide, snap: "Wide" });
  points.push({ width: Math.max(0, available), snap: "Full" });
  return points;
}

/** A drag of one edge: the column grows by twice the outward move (it stays centred), clamped
 * to the minimum and the room, and snaps within 12 pt of Readable, Wide and Full. */
export function draggedWidth(start: number, translation: number, edge: "leading" | "trailing", available: number): number {
  const outwards = edge === "trailing" ? translation : -translation;
  const width = clampedWidth(Math.round(start + 2 * outwards), available);
  let nearest: { width: number } | null = null;
  for (const p of snapPoints(available)) {
    if (!nearest || Math.abs(p.width - width) < Math.abs(nearest.width - width)) nearest = p;
  }
  return nearest && Math.abs(nearest.width - width) <= COLUMN.snapDistance ? nearest.width : width;
}

/** What is kept for a width: Readable and Wide by name, the whole room as Full. */
export function storedWidth(width: number, available: number): number {
  if (Math.abs(width - COLUMN.readable) < 0.5) return COLUMN.readable;
  if (Math.abs(width - COLUMN.wide) < 0.5) return COLUMN.wide;
  if (width >= available - 0.5) return COLUMN.full;
  return width;
}

/** The readout while resizing: "720 pt · Readable", or the points alone between snaps. */
export function widthReadout(width: number, available: number): string {
  const points = `${Math.round(width)} pt`;
  const snap = snapPoints(available).find((p) => Math.abs(p.width - width) < 0.5)?.snap;
  return snap ? `${points} · ${snap}` : points;
}
