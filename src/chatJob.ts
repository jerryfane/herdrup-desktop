// A background job's result in a chat, in words (owner 2026-12-29): the note holds the command and
// what it wrote, the chat's line only how it ended.
import type { Entry } from "./interactionModel";

/** The server keeps this much of a note's text and marks what it cut with "…" at the end
 *  (herdr NOTE_BODY_MAX_CHARS). */
const NOTE_LIMIT = 4000;

/** How one job ended by its part of the note: a command left running says "exit <code>" on its
 *  first own line, any other that failed "[exit code <code>]" on its last. Null where that end
 *  was cut off. */
function succeeded(part: string, cut: boolean): boolean | null {
 const text = part.replace(/^\s*Resume your work[^\n]*/, "").trim();
 const code = /^exit (\d+)(?:\n|$)/.exec(text)?.[1] ?? /\n?\[exit code (\d+)\]$/.exec(text)?.[1];
 return code !== undefined ? Number(code) === 0 : cut ? null : true;
}

/** How the job or jobs of an `async_result` note ended. `outcome` is "unknown" when the note was
 *  cut before it says, unless a job in it is known to have failed. */
export function jobWords(entry: Entry): { text: string; outcome: "done" | "failed" | "unknown" } {
 const body = entry.body ?? "", cut = body.length >= NOTE_LIMIT && body.endsWith("…");
 const many = Number(/^(\d+) background jobs\b/i.exec(entry.title ?? "")?.[1] ?? 1);
 const parts = many > 1 ? body.split(/^── Job [^\n]*$/m).slice(1) : [body];
 const ends = parts.map((part, i) => succeeded(part, cut && i === parts.length - 1));
 const failures = ends.filter(end => end === false).length;
 const known = parts.length >= many && !ends.includes(null);
 const outcome = failures ? "failed" : known ? "done" : "unknown", verb = known ? "finished" : "ended";
 if (many > 1) return { text: `${many} background jobs ${verb}${failures ? `, ${failures} failed` : ""}`, outcome };
 return { text: `Background job ${failures ? "failed" : verb}`, outcome };
}
