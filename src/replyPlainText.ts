// Converts markdown into clean plain text suitable for the free on-device
// speech synthesizer fallback when no OpenRouter key is configured or when
// the user clicks "Use device voice". Ported from iOS ReplySpeechPlainText.

export const CODE_BLOCK_PLACEHOLDER = "There's a code block here.";

export function spokenPlainTextFromMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const outputLines: string[] = [];
  let activeFenceChar: string | null = null;
  let activeFenceLength = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    if (activeFenceChar !== null) {
      if (isClosingFence(trimmed, activeFenceChar, activeFenceLength)) {
        activeFenceChar = null;
        activeFenceLength = 0;
      }
      continue;
    }

    const opening = openingFence(trimmed);
    if (opening) {
      activeFenceChar = opening.char;
      activeFenceLength = opening.length;
      outputLines.push(CODE_BLOCK_PLACEHOLDER);
      continue;
    }

    if (!trimmed) {
      if (outputLines[outputLines.length - 1] !== "") outputLines.push("");
      continue;
    }

    if (isHorizontalRule(trimmed) || isTableSeparatorRow(trimmed)) continue;

    if (isTableRow(trimmed)) {
      const spokenRow = formatTableRow(trimmed);
      if (spokenRow) outputLines.push(spokenRow);
      continue;
    }

    const stripped = stripLinePrefix(trimmed);
    const cleaned = cleanInlineMarkdown(stripped);
    if (cleaned) outputLines.push(cleaned);
  }

  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of outputLines) {
    if (!line) {
      if (current.length) {
        paragraphs.push(current.join(" "));
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  if (current.length) paragraphs.push(current.join(" "));
  return paragraphs.join("\n\n");
}

function openingFence(trimmed: string): { char: string; length: number } | null {
  const first = trimmed[0];
  if (first !== "`" && first !== "~") return null;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === first) count++;
  if (count < 3) return null;
  if (first === "`" && trimmed.slice(count).includes("`")) return null;
  return { char: first, length: count };
}

function isClosingFence(trimmed: string, char: string, minLength: number): boolean {
  if (trimmed[0] !== char) return false;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === char) count++;
  return count >= minLength && trimmed.slice(count).trim() === "";
}

function isHorizontalRule(trimmed: string): boolean {
  const compact = trimmed.replace(/\s+/g, "");
  if (compact.length < 3) return false;
  const first = compact[0];
  if (first !== "-" && first !== "*" && first !== "_") return false;
  for (let i = 1; i < compact.length; i++) if (compact[i] !== first) return false;
  return true;
}

function isTableSeparatorRow(trimmed: string): boolean {
  return trimmed.includes("|") && trimmed.includes("-") && /^[|\-: \t]+$/.test(trimmed);
}

function splitTableCells(trimmed: string): string[] {
  let body = trimmed;
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);
  return body.split("|").map(cell => cell.trim());
}

function isTableRow(trimmed: string): boolean {
  return trimmed.includes("|") && splitTableCells(trimmed).length >= 2;
}

function formatTableRow(trimmed: string): string {
  const cells = splitTableCells(trimmed).map(cleanInlineMarkdown).filter(Boolean);
  if (!cells.length) return "";
  const joined = cells.join(", ");
  return /[.!?]$/.test(joined) ? joined : `${joined}.`;
}

function stripLinePrefix(line: string): string {
  let s = line;
  while (s.startsWith(">")) s = s.slice(1).trimStart();
  const heading = s.match(/^#{1,6}(?:[ \t]+|$)(.*)$/);
  if (heading) s = (heading[1] ?? "").replace(/[ \t]*#+[ \t]*$/, "").trim();
  const bullet = s.match(/^[-*+][ \t]+(.*)$/);
  if (bullet) s = (bullet[1] ?? "").trimStart();
  else {
    const ordered = s.match(/^\d+[.)][ \t]+(.*)$/);
    if (ordered) s = (ordered[1] ?? "").trimStart();
  }
  if (/^\[[ xX]\] /.test(s)) s = s.slice(4).trimStart();
  return s;
}

function cleanInlineMarkdown(input: string): string {
  let s = input;
  s = replaceMarkdownLinks(s, true);
  s = replaceMarkdownLinks(s, false);
  s = s.replace(/`+([^`]+)`+/g, "$1");
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "$1");
  s = s.replace(/___([^_]+)___/g, "$1");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/(^|[^\w*])\*([^*]+)\*(?=[^\w*]|$)/g, "$1$2");
  s = s.replace(/(^|[^\w_])_([^_]+)_(?=[^\w_]|$)/g, "$1$2");
  return s.replace(/\s+/g, " ").trim();
}

function replaceMarkdownLinks(input: string, imagesOnly: boolean): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const isImage = input[i] === "!" && input[i + 1] === "[";
    const isLink = input[i] === "[";
    if ((imagesOnly && isImage) || (!imagesOnly && isLink)) {
      const bracketStart = imagesOnly ? i + 1 : i;
      const closeBracket = input.indexOf("]", bracketStart + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          out += input.slice(bracketStart + 1, closeBracket);
          i = closeParen + 1;
          continue;
        }
      }
    }
    out += input[i];
    i++;
  }
  return out;
}
