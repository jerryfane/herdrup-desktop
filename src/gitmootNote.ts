import { errorText, herdrErrorCode } from "./errors";
import type { Entry } from "./interactionModel";
import type { GitmootMessage } from "./mygo";

export interface ParsedGitmootMessage {
 id: string;
 kind: string;
 thread?: string;
 from?: string;
 excerpt: string;
}

export interface ParsedGitmootNote {
 to?: string;
 messages: ParsedGitmootMessage[];
 parsed: boolean;
 senders: string;
 kind: string;
 excerpt: string;
}

const FOOTER_RE = /\r?\n\r?\nMessage IDs?:\s*([^\r\n]+)/i;
const HEADER_IDS_RE = /\b\d+\s+messages?:\s*([0-9,\s]+)/i;
const MESSAGE_BLOCK_RE = /\bmessage\s+(\d+)\s+\[([^\]]+)\](?:\s+thread\s+(\d+))?(?:\s+from\s+([^\s;:,]+))?(?:\s*;\s*gitmoot\s+message\s+show\s+\d+)?\s*:\s*/gi;
const ORG_REPLY_RE = /\borg-reply:([A-Za-z0-9_.-]+)\b/;
const AWAITED_FACT_RE = /\bawaited fact for ([A-Za-z0-9_.-]+)\b/i;

function normalizeLine(text: string): string {
 return text.replace(/\s+/g, " ").trim();
}

function firstLine(text?: string): string {
 if (!text) return "";
 for (const line of text.split(/\r?\n/)) {
  const trimmed = normalizeLine(line);
  if (trimmed) return trimmed;
 }
 return "";
}

function extractTo(body: string, title: string): string | undefined {
 for (const source of [body, title]) {
  if (!source) continue;
  const orgReply = ORG_REPLY_RE.exec(source);
  if (orgReply?.[1]) return orgReply[1];
  const awaited = AWAITED_FACT_RE.exec(source);
  if (awaited?.[1]) return awaited[1];
 }
 return undefined;
}

function extractDigitIDs(text: string): string[] {
 const ids: string[] = [];
 for (const m of text.matchAll(/\b(\d+)\b/g)) {
  if (m[1]) ids.push(m[1]);
 }
 return ids;
}

/** Pure parser for Gitmoot wake notes (`TranscriptEntry::Note { source: "gitmoot" }`).
 *  Extracts recipient role, per-message metadata/excerpts, and all referenced message IDs
 *  without any network call; falls back to the note's title/from/body when nothing parses. */
export function parseGitmootNote(entry: {
 title?: string;
 from?: string;
 body?: string;
 message_ids?: readonly (string | number)[];
}): ParsedGitmootNote {
 const rawBody = entry.body ?? "";
 const rawTitle = entry.title ?? "";
 const to = extractTo(rawBody, rawTitle);

 let bodyWithoutFooter = rawBody;
 const footerIDs: string[] = [];
 const footerMatch = FOOTER_RE.exec(rawBody);
 if (footerMatch) {
  bodyWithoutFooter = rawBody.slice(0, footerMatch.index);
  if (footerMatch[1]) footerIDs.push(...extractDigitIDs(footerMatch[1]));
 }

 const headerIDs: string[] = [];
 const headerMatch = HEADER_IDS_RE.exec(bodyWithoutFooter);
 if (headerMatch?.[1]) {
  headerIDs.push(...extractDigitIDs(headerMatch[1]));
 }

 const blockMatches: Array<{
  index: number;
  end: number;
  id: string;
  kind: string;
  thread?: string;
  from?: string;
 }> = [];
 MESSAGE_BLOCK_RE.lastIndex = 0;
 for (const m of bodyWithoutFooter.matchAll(MESSAGE_BLOCK_RE)) {
  if (m.index === undefined || !m[1]) continue;
  blockMatches.push({
   index: m.index,
   end: m.index + m[0].length,
   id: m[1],
   kind: (m[2] ?? "message").trim() || "message",
   thread: m[3]?.trim() || undefined,
   from: m[4]?.trim() || undefined,
  });
 }

 const byID = new Map<string, ParsedGitmootMessage>();
 const orderedIDs: string[] = [];
 const pushID = (id: string) => {
  if (!/^\d+$/.test(id)) return;
  if (!orderedIDs.includes(id)) orderedIDs.push(id);
 };

 // Prefer explicit server-supplied message_ids ordering when present, then parsed blocks, then header/footer IDs.
 if (Array.isArray(entry.message_ids)) {
  for (const raw of entry.message_ids) {
   const id = String(raw).trim();
   pushID(id);
  }
 }

 for (let i = 0; i < blockMatches.length; i++) {
  const cur = blockMatches[i]!;
  const nextIndex = i + 1 < blockMatches.length ? blockMatches[i + 1]!.index : bodyWithoutFooter.length;
  const excerpt = normalizeLine(bodyWithoutFooter.slice(cur.end, nextIndex));
  pushID(cur.id);
  if (!byID.has(cur.id)) {
   byID.set(cur.id, {
    id: cur.id,
    kind: cur.kind,
    ...(cur.thread ? { thread: cur.thread } : {}),
    ...(cur.from ? { from: cur.from } : {}),
    excerpt,
   });
  }
 }

 for (const id of headerIDs) pushID(id);
 for (const id of footerIDs) pushID(id);

 const messages: ParsedGitmootMessage[] = orderedIDs.map(id => byID.get(id) ?? {
  id,
  kind: "message",
  ...(entry.from?.trim() ? { from: entry.from.trim() } : {}),
  excerpt: "",
 });

 if (messages.length === 0) {
  return {
   ...(to ? { to } : {}),
   messages: [],
   parsed: false,
   senders: entry.from?.trim() || "Gitmoot",
   kind: "",
   excerpt: firstLine(rawTitle) || firstLine(rawBody) || "Gitmoot note",
  };
 }

 const uniqueSenders: string[] = [];
 for (const m of messages) {
  if (m.from && !uniqueSenders.includes(m.from)) uniqueSenders.push(m.from);
 }
 const senders = uniqueSenders.length ? uniqueSenders.join(", ") : (entry.from?.trim() || "Gitmoot");
 const kind = messages.find(m => m.kind)?.kind || "message";
 let excerpt = "";
 for (let i = messages.length - 1; i >= 0; i--) {
  if (messages[i]!.excerpt) { excerpt = messages[i]!.excerpt; break; }
 }
 if (!excerpt) excerpt = firstLine(rawTitle) || firstLine(rawBody) || `Gitmoot · ${messages.length} message${messages.length === 1 ? "" : "s"}`;

 return {
  ...(to ? { to } : {}),
  messages,
  parsed: true,
  senders,
  kind,
  excerpt,
 };
}

/** Plain-language explanation for a `gitmoot.message.show` error. */
export function gitmootErrorReason(error: unknown): string {
 const code = herdrErrorCode(error);
 switch (code) {
  case "gitmoot_missing":
   return "Gitmoot is not installed on this host.";
  case "gitmoot_message_not_found":
   return "This message was not found in Gitmoot.";
  case "invalid_params":
   return "Invalid message ID.";
  case "gitmoot_failed":
   return "Gitmoot could not read this message.";
  default: {
   const text = errorText(error).trim();
   return text || "Could not load full message.";
  }
 }
}

const sessionCache = new Map<string, GitmootMessage>();

/** Clears cached Gitmoot messages on disconnect/idle. */
export function forgetGitmootMessages() {
 sessionCache.clear();
}

function formatCardTime(tsMs: number): string {
 if (!tsMs || tsMs <= 0) return "";
 return new Date(tsMs).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function metaPillText(id: string, thread?: string, replyTo?: string): string {
 const parts = [`#${id}`];
 if (thread) parts.push(`thread #${thread}`);
 if (replyTo) parts.push(`reply-to #${replyTo}`);
 return parts.join(" · ");
}

/** 8B compact 2-row neutral Gitmoot note card (no network call). */
export function renderGitmootNoteCard(
 entry: Entry,
 onOpen: () => void,
 iconNode: HTMLElement,
): HTMLButtonElement {
 const parsed = parseGitmootNote(entry);
 const card = document.createElement("button");
 card.type = "button";
 card.className = "chat-message chat-note chat-note-gm";
 card.onclick = onOpen;
 card.setAttribute(
  "aria-label",
  parsed.messages.length > 1
   ? `Gitmoot, ${parsed.messages.length} messages from ${parsed.senders}: ${parsed.excerpt}`
   : `Gitmoot message from ${parsed.senders}: ${parsed.excerpt}`,
 );

 const body = document.createElement("span");
 body.className = "chat-gm-body";

 const head = document.createElement("span");
 head.className = "chat-gm-head";

 const from = document.createElement("span");
 from.className = "chat-gm-from";
 from.textContent = parsed.senders;
 head.append(from);

 const time = formatCardTime(entry.ts_ms);
 const metaParts = [
  parsed.to ? `→ ${parsed.to}` : "",
  parsed.kind,
  time,
 ].filter(Boolean);
 if (metaParts.length) {
  const meta = document.createElement("span");
  meta.className = "chat-gm-meta";
  meta.textContent = metaParts.join(" · ");
  head.append(meta);
 }

 const line = document.createElement("span");
 line.className = "chat-gm-line";
 line.textContent = parsed.excerpt;

 body.append(head, line);
 card.append(iconNode, body);

 if (parsed.messages.length > 1) {
  const badge = document.createElement("span");
  badge.className = "chat-gm-count";
  badge.textContent = String(parsed.messages.length);
  badge.setAttribute("aria-label", `${parsed.messages.length} messages`);
  card.append(badge);
 }

 const chevron = document.createElement("span");
 chevron.className = "chat-note-chevron";
 chevron.textContent = "›";
 chevron.setAttribute("aria-hidden", "true");
 card.append(chevron);

 return card;
}

export interface GitmootSheetOptions {
 entry: Entry;
 cacheScope: string;
 canFetch: boolean;
 isGuest: boolean;
 fetchMessage: (id: string) => Promise<GitmootMessage>;
 renderMarkdown: (text: string) => HTMLElement;
 returnFocus?: HTMLElement | null;
 onClose?: () => void;
}

/** 8B stacked thread sheet: stacks all referenced Gitmoot messages chronologically with
 *  hairline dividers, parallel fetching with per-message loading/error states, and session cache. */
export function openGitmootNoteSheet(opts: GitmootSheetOptions): HTMLDialogElement {
 const parsed = parseGitmootNote(opts.entry);
 const count = parsed.messages.length;

 const dialog = document.createElement("dialog");
 dialog.className = "subagent-sheet chat-gm-sheet";
 dialog.setAttribute("aria-label", count > 0 ? `Gitmoot · ${count} message${count === 1 ? "" : "s"}` : "Gitmoot");

 const header = document.createElement("header");
 header.className = "chat-gm-sheet-head";

 const heading = document.createElement("div");
 heading.className = "chat-gm-sheet-heading";
 const title = document.createElement("strong");
 title.textContent = count > 0 ? `Gitmoot · ${count} message${count === 1 ? "" : "s"}` : "Gitmoot";
 heading.append(title);

 const subtitle = document.createElement("small");
 subtitle.className = "chat-gm-sheet-sub";
 if (parsed.to) {
  subtitle.textContent = `to ${parsed.to}`;
 } else {
  subtitle.hidden = true;
 }
 heading.append(subtitle);

 const done = document.createElement("button");
 done.type = "button";
 done.className = "button-secondary button-compact";
 done.textContent = "Done";
 done.onclick = () => closeDialog();

 header.append(heading, done);

 const scroll = document.createElement("div");
 scroll.className = "chat-gm-scroll";
 scroll.tabIndex = 0;

 const closeDialog = () => {
  if (typeof dialog.close === "function") dialog.close();
  else {
   dialog.removeAttribute("open");
   dialog.dispatchEvent(new Event("close"));
  }
 };

 dialog.addEventListener("click", event => {
  if (event.target === dialog) closeDialog();
 });
 dialog.addEventListener("keydown", event => {
  if (event.key === "Escape") {
   event.preventDefault();
   closeDialog();
  }
 });
 dialog.addEventListener("close", () => {
  dialog.remove();
  if (opts.returnFocus?.isConnected) opts.returnFocus.focus();
  opts.onClose?.();
 }, { once: true });

 const fallbackTime = formatCardTime(opts.entry.ts_ms);

 if (count === 0) {
  const fallback = document.createElement("article");
  fallback.className = "chat-gm-item";
  const body = document.createElement("div");
  body.className = "chat-gm-item-body";
  body.append(opts.renderMarkdown(opts.entry.body || opts.entry.title || ""));
  fallback.append(body);
  scroll.append(fallback);
 } else {
  for (const msg of parsed.messages) {
   const article = document.createElement("article");
   article.className = "chat-gm-item";
   article.dataset.messageId = msg.id;

   const itemHead = document.createElement("div");
   itemHead.className = "chat-gm-item-head";

   const metaGroup = document.createElement("div");
   metaGroup.className = "chat-gm-item-meta";

   const fromEl = document.createElement("strong");
   fromEl.className = "chat-gm-item-from";
   fromEl.textContent = msg.from || parsed.senders || "Gitmoot";

   const kindPill = document.createElement("span");
   kindPill.className = "chat-gm-pill";
   kindPill.textContent = msg.kind || "message";

   const idPill = document.createElement("span");
   idPill.className = "chat-gm-pill chat-gm-pill-id";
   idPill.textContent = metaPillText(msg.id, msg.thread);

   metaGroup.append(fromEl, kindPill, idPill);

   const timeEl = document.createElement("span");
   timeEl.className = "chat-gm-item-time";
   timeEl.textContent = fallbackTime;

   itemHead.append(metaGroup, timeEl);

   const bodyEl = document.createElement("div");
   bodyEl.className = "chat-gm-item-body";

   const statusEl = document.createElement("p");
   statusEl.className = "chat-gm-item-status";
   statusEl.hidden = true;

   const applyFull = (full: GitmootMessage) => {
    if (full.from) fromEl.textContent = full.from;
    if (full.kind) kindPill.textContent = full.kind;
    idPill.textContent = metaPillText(full.id || msg.id, full.thread_id || msg.thread, full.reply_to);
    if (full.created_at) timeEl.textContent = full.created_at;
    if (full.to && subtitle.hidden) {
     subtitle.textContent = `to ${full.to}`;
     subtitle.hidden = false;
    }
    bodyEl.replaceChildren(opts.renderMarkdown(full.message || msg.excerpt || ""));
    statusEl.hidden = true;
    article.dataset.state = "loaded";
   };

   const applyFallback = (reason: string) => {
    if (msg.excerpt) {
     bodyEl.replaceChildren(opts.renderMarkdown(msg.excerpt));
    } else {
     bodyEl.replaceChildren();
    }
    statusEl.textContent = reason;
    statusEl.hidden = false;
    article.dataset.state = "fallback";
   };

   article.append(itemHead, bodyEl, statusEl);
   scroll.append(article);

   if (!opts.canFetch || opts.isGuest) {
    applyFallback(
     opts.isGuest
      ? "Full Gitmoot messages are not available in shared views."
      : "Full message could not be loaded: this server does not support gitmoot.message.show yet.",
    );
    continue;
   }

   const cacheKey = `${opts.cacheScope}\0${msg.id}`;
   const cached = sessionCache.get(cacheKey);
   if (cached) {
    applyFull(cached);
    continue;
   }

   // Per-message loading state (keep parsed excerpt visible while full text loads).
   article.dataset.state = "loading";
   if (msg.excerpt) bodyEl.replaceChildren(opts.renderMarkdown(msg.excerpt));
   statusEl.textContent = "Loading full message…";
   statusEl.hidden = false;

   void opts.fetchMessage(msg.id).then(
    full => {
     sessionCache.set(cacheKey, full);
     if (!dialog.isConnected) return;
     applyFull(full);
    },
    err => {
     if (!dialog.isConnected) return;
     applyFallback(`Full message could not be loaded: ${gitmootErrorReason(err)}`);
    },
   );
  }
 }

 dialog.append(header, scroll);
 document.body.append(dialog);
 if (typeof dialog.showModal === "function") dialog.showModal();
 else dialog.setAttribute("open", "");
 done.focus();
 return dialog;
}
