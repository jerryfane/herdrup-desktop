import type { MarkedExtension, Token } from "marked";

// Block directives in chat replies (omp's `:::name Title` … `:::`), as callouts, collapsed details
// and titled sections. Pure: no DOM; chatMarkdown.ts draws the icons into the slots left here.
//
// - An opener is 3+ colons, a lowercase name and an optional title, indented up to 3 spaces. Its
//   closer is a line of only colons, as many as the opener's. An outer block uses more colons than
//   the ones nested in it; one nested with as many colons as its outer block needs its own closer.
// - Lines inside a fenced code block (``` or ~~~) are never directives.
// - An opener with no closer (a reply still streaming in) runs to the end of the text; a line of
//   only colons that closes nothing is dropped.
// - The body is Markdown, nested directives included; the title is inline Markdown.

const OPENER = /^ {0,3}(:{3,})([a-z]+)(?:[ \t]+(.*))?$/;
const CLOSER = /^ {0,3}(:{3,})[ \t]*$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;

/** Callout names, with the SF Symbol and the Phosphor stand-in (third_party/phosphor/web) chatMarkdown.ts draws. */
export const CALLOUT_ICONS = {
 note: { symbol: "info.circle", phosphor: "info" },
 tip: { symbol: "lightbulb", phosphor: "lightbulb" },
 important: { symbol: "exclamationmark.circle", phosphor: "warning-circle-bold" },
 warning: { symbol: "exclamationmark.triangle", phosphor: "warning" },
 caution: { symbol: "exclamationmark.octagon", phosphor: "warning" },
 insight: { symbol: "sparkles", phosphor: "sparkle-bold" },
} as const;
export type CalloutKind = keyof typeof CALLOUT_ICONS;
const isCallout = (name: string): name is CalloutKind => Object.hasOwn(CALLOUT_ICONS, name);
/** Children drawn as titled sections, stacked (tabs, columns and cards are not interactive here). */
const LAYOUT: Record<string, string> = {
 tab: "chat-directive-section", column: "chat-directive-section", card: "chat-directive-section",
 tabs: "chat-directive-group", columns: "chat-directive-group", cards: "chat-directive-group",
};

export type DirectiveToken = {
 type: "chatDirective";
 raw: string;
 /** The directive's name; "" for a stray closer, which renders nothing. */
 name: string;
 /** The title as written, else the name's default (a callout's capitalized name, "Details"). */
 title: string;
 titleTokens: Token[];
 tokens: Token[];
};

/** The directive at the start of `src`: its whole source and body, or a stray closer, or null. */
export function directiveAt(src: string): { raw: string; name: string; title: string; body: string } | null {
 let i = 0;
 while (i < 3 && src[i] === " ") i++;
 if (src[i] !== ":") return null;
 const lineEnd = (from: number) => { const n = src.indexOf("\n", from); return n < 0 ? src.length : n; };
 const firstEnd = lineEnd(0);
 const first = src.slice(0, firstEnd);
 const next = Math.min(firstEnd + 1, src.length);
 const opener = OPENER.exec(first);
 if (!opener) return CLOSER.test(first) ? { raw: src.slice(0, next), name: "", title: "", body: "" } : null;
 const colons = opener[1]!.length;
 let depth = 1, fence: string | null = null;
 for (let start = next; start < src.length;) {
  const end = lineEnd(start);
  const line = src.slice(start, end);
  const after = Math.min(end + 1, src.length);
  const fenced = FENCE.exec(line);
  if (fence) {
   if (fenced && fenced[1]![0] === fence[0] && fenced[1]!.length >= fence.length && !line.slice(fenced[0].length).trim()) fence = null;
  } else if (fenced) {
   fence = fenced[1]!;
  } else if (line.includes(":")) {
   const nested = OPENER.exec(line);
   if (nested && nested[1]!.length === colons) depth++;
   const closer = !nested && CLOSER.exec(line);
   if (closer && closer[1]!.length === colons && --depth === 0) {
    return { raw: src.slice(0, after), name: opener[2]!, title: (opener[3] ?? "").trim(), body: src.slice(next, start) };
   }
  }
  start = after;
 }
 return { raw: src, name: opener[2]!, title: (opener[3] ?? "").trim(), body: src.slice(next) };
}

/** Whether the line starting at `src[i]` is a directive opener or a line of only colons. */
function directiveLine(src: string, i: number): boolean {
 let j = i;
 while (j - i < 3 && src[j] === " ") j++;
 if (!src.startsWith(":::", j)) return false;
 const end = src.indexOf("\n", j);
 const line = src.slice(i, end < 0 ? src.length : end);
 return OPENER.test(line) || CLOSER.test(line);
}

export const chatDirectiveExtension: MarkedExtension = {
 extensions: [{
  name: "chatDirective",
  level: "block",
  // Where the paragraph starting just before `src` gives way to a directive line, so an opener or
  // closer right under a line of text is not read into that paragraph. As in chatMath.ts's
  // mathBlock, the search stays inside the paragraph marked's own rule finds, so a long reply
  // stays linear.
  start(src) {
   if (!this.lexer.state.top) return undefined;
   const paragraph = this.lexer.options.tokenizer!.rules.block.paragraph;
   const first = src.startsWith("\n") ? 1 : 0;
   const end = first + (paragraph.exec(src.slice(first))?.[0].length ?? 0);
   for (let i = src.indexOf("\n"); i >= 0 && i < end; i = src.indexOf("\n", i + 1)) {
    if (directiveLine(src, i + 1)) return i + 1;
   }
   return undefined;
  },
  tokenizer(src): DirectiveToken | undefined {
   const found = directiveAt(src);
   if (!found) return undefined;
   const title = found.title || (isCallout(found.name) ? found.name[0]!.toUpperCase() + found.name.slice(1) : found.name === "details" ? "Details" : "");
   const token: DirectiveToken = { type: "chatDirective", raw: found.raw, name: found.name, title, titleTokens: [], tokens: [] };
   if (!found.name) return token;
   this.lexer.inline(title, token.titleTokens);
   this.lexer.blockTokens(found.body, token.tokens);
   return token;
  },
  renderer(generic) {
   const token = generic as DirectiveToken;
   if (!token.name) return "";
   const title = token.titleTokens.length ? this.parser.parseInline(token.titleTokens) : "";
   const body = this.parser.parse(token.tokens);
   if (isCallout(token.name)) {
    return `<aside class="chat-callout" data-callout="${token.name}"><div class="chat-callout-head">`
     + `<span class="chat-callout-icon" data-callout-icon="${token.name}" aria-hidden="true"></span>`
     + `<span class="chat-callout-title">${title}</span></div>`
     + (body ? `<div class="chat-callout-body">${body}</div>` : "") + `</aside>\n`;
   }
   if (token.name === "details") {
    return `<details class="chat-details"><summary class="chat-details-summary">`
     + `<span class="chat-work-chevron" data-directive-chevron="" aria-hidden="true"></span>`
     + `<span class="chat-details-title">${title}</span></summary>`
     + `<div class="chat-details-body">${body}</div></details>\n`;
   }
   const heading = title ? `<div class="chat-directive-title">${title}</div>` : "";
   return `<section class="${LAYOUT[token.name] ?? "chat-directive"}" data-directive="${token.name}">${heading}${body}</section>\n`;
  },
  childTokens: ["titleTokens", "tokens"],
 }],
};
