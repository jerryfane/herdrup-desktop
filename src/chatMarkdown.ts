import { Marked, type Token, type Tokens } from "marked";
import DOMPurify from "dompurify";
import { Desk } from "./mygo";
import { selfCopyingCodeBlock } from "./codeBlock";
import { prepareMarkdownTables } from "./markdownTable";
import { MESSAGE_SANITIZE_CONFIG, TASK_BOXES, taskBox } from "./messageSanitize";
import { accessibilityLabel, diagramKind, sanitizeSVG, svgVariables } from "./svgDiagram";
import { chatMathExtension } from "./chatMath";
import type * as MathRender from "./chatMathRender";
import { chatReplyImageExtension, hydrateReplyImages, type ReplyImageLoader } from "./chatReplyImage";
import { CALLOUT_ICONS, chatDirectiveExtension, withChartCollector, type CalloutKind, type DirectiveToken } from "./chatDirectives";
import { buildChartElement } from "./chatChartRender";
import { hydrateVisualDirectives } from "./chatVisualBlocks";
import { appleSymbols } from "./platform";
import { symbol } from "./symbol";
import infoIcon from "../third_party/phosphor/web/info.svg?url";
import lightbulbIcon from "../third_party/phosphor/web/lightbulb.svg?url";
import warningIcon from "../third_party/phosphor/web/warning.svg?url";
import warningCircleIcon from "../third_party/phosphor/web/warning-circle-bold.svg?url";
import sparkleIcon from "../third_party/phosphor/web/sparkle-bold.svg?url";

// Chat's own Markdown: marked's defaults plus LaTeX math (chatMath.ts), local reply
// images (chatReplyImage.ts) and block directives (chatDirectives.ts), kept off the
// shared instance that Gram renders with.
const marked = new Marked(chatMathExtension, chatReplyImageExtension, chatDirectiveExtension, TASK_BOXES);
const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const HTML_TAG_NAME = /^<\/?([a-z][a-z0-9]*)(?:[\s/>]|$)/i;
const READABLE_KEPT_TAGS = new Set(["strong", "em", "del", "code", "a", "script", "style"]);
const HTML_TAGS = new Set([
 "a", "abbr", "address", "area", "article", "aside", "audio", "b", "base", "bdi", "bdo", "blockquote",
 "body", "br", "button", "canvas", "caption", "cite", "code", "col", "colgroup", "data", "datalist",
 "dd", "del", "details", "dfn", "dialog", "div", "dl", "dt", "em", "embed", "fieldset", "figcaption",
 "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hgroup", "hr",
 "html", "i", "iframe", "img", "input", "ins", "kbd", "label", "legend", "li", "link", "main", "map",
 "mark", "math", "menu", "meta", "meter", "nav", "noscript", "object", "ol", "optgroup", "option",
 "output", "p", "picture", "pre", "progress", "q", "rp", "rt", "ruby", "s", "samp", "script",
 "search", "section", "select", "slot", "small", "source", "span", "strong", "style", "sub",
 "summary", "sup", "svg", "table", "tbody", "td", "template", "textarea", "tfoot", "th", "thead",
 "time", "title", "tr", "track", "u", "ul", "var", "video", "wbr",
 // No longer standard, still understood by every browser.
 "acronym", "big", "center", "font", "marquee", "nobr", "strike", "tt",
]);
/** For single lines: a tag is text there ("Promise<string>"), so it is shown, not dropped. */
export const inlineMarked = new Marked(chatMathExtension, chatReplyImageExtension, chatDirectiveExtension, {
 renderer: {
  html: ({ text }) => /^<br\s*\/?>$/i.test(text) ? "<br>" : escapeHtml(text),
 },
});
/** Tags without a closing tag that are no type argument. `p` is left out: "FC<P>" is one. */
const UNCLOSED_TAGS = new Set(["br", "hr", "wbr", "img"]);
/** Tags whose closing tag is optional, by what they stand in: elsewhere "List<LI>" is a type argument. */
const OPTIONAL_CLOSE: Record<string, readonly string[]> = {
 li: ["ul", "ol", "menu"], dt: ["dl"], dd: ["dl"],
 thead: ["table"], tbody: ["table"], tfoot: ["table"], tr: ["table"], td: ["table"], th: ["table"],
};
/** Turns type arguments that share a name with an HTML tag ("Promise<object>") into text: a bare
 *  opening tag right after a word that nothing closes. "H<sub>2</sub>O" stays a tag. A drawing's
 *  own tags are dropped only between <svg> and </svg>: elsewhere "<path>" stands for something to fill in. */
function keepTypeArguments(tokens: Token[]): Token[] {
 const open = new Map<string, number>();
 return tokens.map((token, index) => {
  if ("tokens" in token && token.tokens) token.tokens = keepTypeArguments(token.tokens);
  if (token.type !== "html") return token;
  const tag = /^<(\/?)([a-z][a-z0-9]*)/i.exec(token.raw), name = tag?.[2]?.toLowerCase();
  if (!tag || !name) return token;
  const closesLater = (name: string) => tokens.slice(index + 1).some(later => later.type === "html" && later.raw.toLowerCase().startsWith(`</${name}`));
  const isOpen = (name: string) => (open.get(name) ?? 0) > 0 && closesLater(name);
  const inDrawing = isOpen("svg");
  if (!inDrawing && token.raw.toLowerCase() === `<${name}>` && /\w$/.test(tokens[index - 1]?.raw ?? "")
   && !UNCLOSED_TAGS.has(name) && !OPTIONAL_CLOSE[name]?.some(isOpen) && !closesLater(name)) {
   return { type: "text", raw: token.raw, text: token.raw, escaped: false } as Tokens.Text;
  }
  if (!token.raw.endsWith("/>")) open.set(name, (open.get(name) ?? 0) + (tag[1] ? -1 : 1));
  return inDrawing && !HTML_TAGS.has(name) ? { ...token, text: "" } : token;
 });
}
/** For readable reply copy/selection: drops HTML comments and formatting tags the chat does not
 *  show, while keeping non-HTML angle-bracket text like "Promise<string>". */
export const readableMarked = new Marked(chatMathExtension, chatReplyImageExtension, chatDirectiveExtension, {
 hooks: { processAllTokens: keepTypeArguments },
 renderer: {
  html: ({ text }) => {
   if (/^<!--[\s\S]*?-->$/.test(text)) return "";
   if (/^<br\s*\/?>$/i.test(text)) return "<br>";
   const tag = HTML_TAG_NAME.exec(text)?.[1]?.toLowerCase();
   if (tag && HTML_TAGS.has(tag)) return READABLE_KEPT_TAGS.has(tag) ? text : "";
   return escapeHtml(text);
  },
 },
});
const phosphorIcons: Record<string, string> = {
 info: infoIcon, lightbulb: lightbulbIcon, warning: warningIcon, "warning-circle-bold": warningCircleIcon, "sparkle-bold": sparkleIcon,
};

/** Draws the icons chatDirectives.ts leaves empty: a callout's SF Symbol on a Mac, elsewhere its
 *  Phosphor stand-in (as the turn_end row), and a details block's chevron (as the work rows). */
function hydrateDirectiveIcons(body: HTMLElement) {
 for (const slot of body.querySelectorAll<HTMLElement>(".chat-callout-icon[data-callout-icon]")) {
  const icon = CALLOUT_ICONS[slot.dataset.calloutIcon as CalloutKind];
  if (!icon) continue;
  if (appleSymbols()) { void symbol(icon.symbol, 13, "medium").then(glyph => slot.replaceChildren(glyph)); continue; }
  const glyph = document.createElement("span"); glyph.className = "chat-callout-glyph";
  glyph.style.setProperty("--callout-icon", `url("${phosphorIcons[icon.phosphor]}")`);
  slot.replaceChildren(glyph);
 }
 for (const slot of body.querySelectorAll<HTMLElement>("[data-directive-chevron]")) {
  void symbol("chevron.right", 10, "bold").then(glyph => slot.replaceChildren(glyph));
 }
}
let mathRenderer: typeof MathRender | null = null;
let mathLoading: Promise<typeof MathRender> | null = null;
/** Typesets the math of `body`: at once when KaTeX is loaded, else once it is (its source shows
 *  until then, and stays if it cannot load). */
function typesetMath(body: HTMLElement) {
 if (mathRenderer) { mathRenderer.typesetMath(body); return; }
 mathLoading ??= import("./chatMathRender").then(m => (mathRenderer = m));
 mathLoading.then(m => m.typesetMath(body), () => { mathLoading = null; });
}

type Mermaid = { initialize(options: object): void; render(id: string, text: string): Promise<{ svg: string }> };
declare global { interface Window { mermaid?: Mermaid } }
let loading: Promise<Mermaid> | null = null;
let diagramID = 0;

/** A clicked link's destination: an HTML anchor's href, or a diagram's SVG anchor, which Mermaid
 *  writes as xlink:href. Opened through openExternalURL's scheme allow-list either way. */
export function linkTarget(link: Element): string {
 return link.getAttribute("href") ?? link.getAttributeNS("http://www.w3.org/1999/xlink", "href") ?? link.getAttribute("xlink:href") ?? "";
}

function isLocalFileHref(href: string): boolean {
 const s = href.trim();
 if (!s || s.startsWith("#") || s.startsWith("//")) return false;
 if (/^file:\/\//i.test(s)) return true;
 if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return false;
 return true;
}

function normalizeLocalHref(href: string): string | null {
 let s = href.trim();
 if (/^file:\/\//i.test(s)) {
  const rest = s.slice(7);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const auth = rest.slice(0, slash).toLowerCase();
  if (auth !== "" && auth !== "localhost") return null;
  s = rest.slice(slash);
 }
 const hash = s.indexOf("#");
 if (hash >= 0) s = s.slice(0, hash);
 const query = s.indexOf("?");
 if (query >= 0) s = s.slice(0, query);
 try { s = decodeURIComponent(s); } catch { return null; }
 if (!s || s.endsWith("/") || s.split("/").includes("..")) return null;
 return s;
}
function mermaid(): Promise<Mermaid> {
 if (!loading) {
  const { promise, resolve, reject } = Promise.withResolvers<Mermaid>();
  loading = promise;
  const script = document.createElement("script"); script.src = `${import.meta.env.BASE_URL}mermaid/mermaid.min.js`;
  script.onload = () => {
   if (!window.mermaid) { reject(new Error("Diagram renderer unavailable")); return; }
   // Labels must stay SVG text: the sanitizer below keeps no foreignObject. `secure` makes a
   // diagram's frontmatter or directive unable to turn HTML labels back on; Mermaid deletes
   // those keys at every depth (its sanitize), so flowchart.htmlLabels is held too.
   const secure = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "htmlLabels"];
   window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: "dark", htmlLabels: false, flowchart: { htmlLabels: false }, secure });
   resolve(window.mermaid);
  };
  script.onerror = () => reject(new Error("Could not load diagram renderer"));
  document.head.append(script);
 }
 return loading;
}
export function markdown(text: string, options?: { replyImageLoader?: ReplyImageLoader; onOpenFile?: (path: string) => void }): HTMLElement {
 const body = document.createElement("div"); body.className = "chat-markdown";
 const { result: rawHtml, key: chartKey, charts } = withChartCollector(() => marked.parse(text, { async: false }) as string);
 body.innerHTML = DOMPurify.sanitize(rawHtml, MESSAGE_SANITIZE_CONFIG);
 body.addEventListener("click", (e) => {
  const link = (e.target as HTMLElement).closest("a");
  if (!link) return;
  e.preventDefault();
  const target = linkTarget(link);
  if (!target) return;
  // Local file links (e.g. [Report](report.pdf), [Spec](/tmp/spec.pdf), file:///...) open
  // in the side panel instead of being silently dropped by openExternalURL's scheme allow-list.
  const localPath = link.getAttribute("data-file-path") || (isLocalFileHref(target) ? normalizeLocalHref(target) : null);
  if (localPath) {
   if (options?.onOpenFile) {
    options.onOpenFile(localPath);
   } else {
    link.dispatchEvent(new CustomEvent("herdrup:open-chat-file", { bubbles: true, detail: { path: localPath } }));
   }
   return;
  }
  void Desk.openExternalURL(target).catch(() => {});
 });
 // A fenced block is GramCodeBlock (ChatMarkdownView.swift 51); a diagram replaces
 // its block once drawn, else its source stays as one (ChatMermaidView.swift 190).
 // An SVG is cleaned (svgDiagram.ts) and shown as an image, which runs and loads nothing.
 let variables: Record<string, string> | null = null;
 for (const pre of body.querySelectorAll("pre")) {
  const code = pre.querySelector("code");
  const source = code?.textContent ?? pre.textContent ?? "";
  const language = /(?:^|\s)language-(\S+)/.exec(code?.className ?? "")?.[1] ?? null;
  const host = document.createElement("div"); host.className = "chat-code";
  host.append(selfCopyingCodeBlock(source.replace(/\n$/, ""), language, true));
  pre.replaceWith(host);
  const kind = diagramKind(language, source);
  if (kind === "svg") {
   variables ??= svgVariables(getComputedStyle(document.documentElement));
   const drawn = sanitizeSVG(source.replace(/\n$/, ""), variables);
   if (!drawn) { host.title = "SVG could not be drawn; source is shown."; continue; }
   const diagram = document.createElement("div"); diagram.className = "chat-diagram chat-svg";
   const image = document.createElement("img");
   image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(drawn.svg);
   image.width = drawn.width; image.height = drawn.height;
   image.alt = accessibilityLabel(source);
   diagram.append(image);
   host.replaceWith(diagram);
   continue;
  }
  if (kind !== "mermaid") continue;
  void mermaid().then(m => m.render(`chat-diagram-${++diagramID}`, source)).then(({ svg }) => {
   const diagram = document.createElement("div"); diagram.className = "chat-diagram"; diagram.dataset.source = source;
   diagram.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
   // The sanitizer keeps no foreignObject. Some diagrams (journey) draw an SVG-text copy of
   // each such label; one whose dropped label text appears nowhere else lost it: keep the
   // source instead (#142).
   const words = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();
   const kept = words(diagram.textContent);
   const lost = DOMPurify.removed.some(r => "element" in r && r.element instanceof Element && r.element.localName === "foreignObject"
    && words(r.element.textContent) !== "" && !kept.includes(words(r.element.textContent)));
   if (lost) throw new Error("HTML labels");
   host.replaceWith(diagram);
  }).catch(() => { host.title = "Diagram could not be rendered; source is shown."; });
 }
 // ChatMarkdownTable: a horizontal scroller around a rounded, clipped frame whose
 // columns share the width but never shrink below 96 pt (scaled) each.
 prepareMarkdownTables(body, {
  scroller: "chat-table",
  frame: "chat-table-frame",
  number: "chat-table-number",
  gain: "chat-table-gain",
  math: "chat-math",
 });
 if (charts.length > 0) {
  const used = new Set<number>();
  for (const slot of body.querySelectorAll<HTMLElement>(".chat-chart-slot[data-chart-ref]")) {
   const ref = slot.dataset.chartRef ?? "";
   const prefix = `${chartKey}:`;
   if (!ref.startsWith(prefix)) continue;
   const idx = Number(ref.slice(prefix.length));
   if (!Number.isInteger(idx) || idx < 0 || idx >= charts.length || used.has(idx)) continue;
   used.add(idx);
   const tableEl = slot.querySelector<HTMLElement>(".chat-table");
   const chart = charts[idx]!;
   slot.replaceWith(buildChartElement(chart, tableEl, chart.title ? inline(chart.title) : null));
  }
 }
 if (body.querySelector('section[data-directive="stats"], section[data-directive="steps"], section[data-directive="tree"]')) {
  hydrateVisualDirectives(body);
 }
 if (body.querySelector(".chat-math")) typesetMath(body);
 hydrateReplyImages(body, options?.replyImageLoader);
 if (body.querySelector(".chat-callout-icon, [data-directive-chevron]")) hydrateDirectiveIcons(body);
 return body;
}

/** Inline-only Markdown (bold, italic, strikethrough, code, links), as Swift's ChatInline.styled
 *  draws a line of text; block syntax stays literal text. */
function inline(text: string, parser: Marked = inlineMarked): HTMLSpanElement {
 const span = document.createElement("span");
 span.innerHTML = DOMPurify.sanitize(parser.parseInline(text, { async: false }) as string, {
  ALLOWED_TAGS: ["strong", "em", "del", "code", "a", "br"], ALLOWED_ATTR: ["href"],
 });
 for (const br of span.querySelectorAll("br")) br.replaceWith("\n");
 return span;
}

/** `text` as inline Markdown whose links open through openExternalURL's allow-list. */
export function inlineMarkdown(text: string): HTMLSpanElement {
 const span = inline(text);
 span.addEventListener("click", event => {
  const link = (event.target as HTMLElement).closest("a");
  if (!link) return;
  event.preventDefault(); void Desk.openExternalURL(linkTarget(link)).catch(() => {});
 });
 return span;
}

/** An opening <svg> tag that needs a closing one, or a closing tag. */
const DRAWING_TAG = /<svg(?:\s(?:[^>]*[^>/])?)?>|<\/svg/gi;

/** `html` with `tidy` applied to each whole drawing: a drawing inside another is part of it. */
function tidyDrawings(html: string, tidy: (drawing: string) => string): string {
 let out = "", done = 0, start = 0, depth = 0;
 for (const { 0: tag, index } of html.matchAll(DRAWING_TAG)) {
  if (tag[1] !== "/") { if (depth++ === 0) start = index; continue; }
  if (depth === 0 || --depth > 0) continue;
  const end = index + tag.length;
  out += html.slice(done, start) + tidy(html.slice(start, end));
  done = end;
 }
 return out + html.slice(done);
}

/** How many drawings `token` leaves open: its <svg> tags minus its </svg> tags. Code spans do not count. */
function openDrawings(token: Token): number {
 const tags = "tokens" in token && token.tokens ? token.tokens.filter(part => part.type === "html").map(part => part.raw).join("") : token.raw;
 return (tags.match(DRAWING_TAG) ?? []).reduce((open, tag) => open + (tag[1] === "/" ? -1 : 1), 0);
}

/** A blank line inside a drawing ends its Markdown block. This makes the blocks from <svg> to its
 *  </svg> one again, so that keepTypeArguments sees both. A drawing's <svg> has attributes, or only
 *  blocks that start with a tag follow it; any other <svg> is only named and stays as it is. */
function joinDrawings(tokens: Token[]): Token[] {
 const inDrawing = (token: Token) => ["html", "paragraph", "text", "space"].includes(token.type)
  || token.type === "code" && (token as Tokens.Code).codeBlockStyle === "indented";
 const joined: Token[] = [];
 for (let start = 0; start < tokens.length; start++) {
  const first = tokens[start]!;
  let end = start, open = first.type === "code" || !inDrawing(first) ? 0 : openDrawings(first);
  while (open > 0 && ++end < tokens.length && inDrawing(tokens[end]!)) open += openDrawings(tokens[end]!);
  const drawn = /<svg\s+[^>]/i.test(first.raw) || tokens.slice(start + 1, end + 1).every(token => /^\s*(?:<|$)/.test(token.raw));
  if (end === start || open > 0 || !drawn) { joined.push(first); continue; }
  // The space between two of a drawing's tags is not text. A label (its title too) keeps its own, and stays apart from the next.
  const raw = tidyDrawings(tokens.slice(start, end + 1).map(token => token.raw).join("").trimEnd(),
   drawing => drawing.replace(/\s+/g, " ").replace(/<(text|title|desc|foreignObject)[ >][^]*?<\/\1 ?> ?|(<[^>]*>) (?=<)/gi, (label: string, _name?: string, tag?: string) => tag ?? `${label.trimEnd()} `));
  joined.push({ type: "html", raw, text: raw, block: true, pre: false } as Tokens.HTML);
  start = end;
 }
 return joined;
}

// One selectable text surface, matching Swift's readable message: explicit list
// markers, tab-separated table cells, source for diagrams, and no Copy controls.
export function readableMarkdown(text: string): HTMLElement {
 const blocks = (tokens: Token[], depth = 0, separator = "\n\n"): HTMLElement => {
  const body = document.createElement("span");
  for (const token of joinDrawings(tokens)) {
   let block: Node;
   switch (token.type) {
    case "space": case "checkbox": continue; // A task's marker is emitted by its list item.
    case "heading": {
     const heading = document.createElement("strong"); heading.append(inline(token.text, readableMarked)); block = heading; break;
    }
    case "code": {
     const code = document.createElement("code"); code.textContent = token.text; block = code; break;
    }
    case "hr": block = document.createTextNode("———"); break;
    case "html": {
     const span = inline(token.raw, readableMarked);
     if (!span.textContent?.trim()) continue;
     block = span; break;
    }
    case "chatDirective": {
     // A callout, details or section: its title on a line of its own, then its body.
     const directive = token as unknown as DirectiveToken;
     if (!directive.name) continue;
     const parts = blocks(directive.tokens, depth);
     if (!directive.title) { block = parts; break; }
     const section = document.createElement("span"), title = document.createElement("strong");
     title.append(inline(directive.title, readableMarked)); section.append(title);
     if (parts.childNodes.length) section.append("\n", parts);
     block = section; break;
    }
    case "blockquote": block = blocks((token as Tokens.Blockquote).tokens, depth); break;
    case "list": {
     const list = document.createElement("span");
     token.items.forEach((item: { task: boolean; checked?: boolean; tokens: Token[] }, index: number) => {
      if (index) list.append("\n");
      const marker = item.task ? taskBox(item.checked) : token.ordered ? `${Number(token.start) + index}. ` : "• ";
      list.append("    ".repeat(depth) + marker, blocks(item.tokens, depth + 1, "\n"));
     });
     block = list; break;
    }
    case "table": {
     const table = document.createElement("span");
     const row = (cells: { text: string }[], header: boolean) => {
      const line = document.createElement(header ? "strong" : "span");
      cells.forEach((cell, index) => { if (index) line.append("\t"); line.append(inline(cell.text, readableMarked)); });
      return line;
     };
     table.append(row(token.header, true));
     for (const cells of token.rows) table.append("\n", row(cells, false));
     block = table; break;
    }
    default: block = inline("text" in token ? token.text : token.raw, readableMarked);
   }
   if (body.childNodes.length) body.append(separator);
   body.append(block);
  }
  return body;
 };
 const body = document.createElement("div"); body.className = "chat-readable-text";
 body.append(blocks(marked.lexer(text)));
 body.addEventListener("click", event => {
  const link = (event.target as HTMLElement).closest("a");
  if (!link) return;
  event.preventDefault(); void Desk.openExternalURL(linkTarget(link)).catch(() => {});
 });
 return body;
}
