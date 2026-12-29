// A background job's result in a chat, in words (owner 2026-12-29): the note holds the command and
// what it wrote, the chat's line only how it ended.
import type { Entry } from "./interactionModel";

/** How the job or jobs of an `async_result` note ended. A job says "exit <code>" on its first own
 *  line; one that says nothing of the kind has finished as far as the note tells. */
export function jobWords(entry: Entry): { text: string; failed: boolean } {
 const title = entry.title ?? "", body = (entry.body ?? "").replace(/^\s*Resume your work[^\n]*\n?/, "");
 const many = Number(/^(\d+) background jobs\b/i.exec(title)?.[1] ?? 1);
 const starts = many > 1 ? [...body.matchAll(/^── Job [^\n]*\n(?:Resume your work[^\n]*\n)?(.*)/gm)].map(job => job[1]!) : [body];
 const failures = starts.filter(start => /^\s*exit [1-9]\d*\s*(?:\n|$)/.test(start)).length;
 if (many > 1) return { text: `${many} background jobs finished${failures ? `, ${failures} failed` : ""}`, failed: failures > 0 };
 return { text: `Background job ${failures ? "failed" : "finished"}`, failed: failures > 0 };
}
