import { expect, test } from "bun:test";
import { agentPromptAge, agentPromptSubtitle, buildAgentPromptHistory } from "../src/agentPromptHistoryModel";
import { nextPreviousMine } from "../src/chatJumpMine";
import type { Entry } from "../src/interactionModel";

const now = 1_700_000_000_000;

test("buildAgentPromptHistory extracts user prompts newest-first with reply excerpts, attachments, and attribution", () => {
 const entries: Entry[] = [
  { kind: "user", id: "u1", ts_ms: now - 3_600_000, text: "First\n  multiline   prompt", author: "owner" },
  { kind: "reply", id: "r1a", ts_ms: now - 3_550_000, text: "Working on it", final: false },
  { kind: "reply", id: "r1b", ts_ms: now - 3_500_000, text: "Done with first.", final: true },
  { kind: "user", id: "u-empty", ts_ms: now - 2_000_000, text: "   ", author: "owner" },
  { kind: "user", id: "u2", ts_ms: now - 1_200_000, text: "", files: [{ name: "shot.png" }], author: "guest", author_name: "Alex" },
  { kind: "reply", id: "r2", ts_ms: now - 1_100_000, text: "Looks good", final: true },
  { kind: "user", id: "u3", ts_ms: now - 120_000, text: "gitmoot: review PR #10", author: "owner", origin: "other" },
  { kind: "turn_end", id: "te3", ts_ms: now - 100_000 },
  { kind: "user", id: "u4", ts_ms: now - 30_000, text: "Latest prompt", author: "owner" },
 ];

 const items = buildAgentPromptHistory(entries);
 expect(items.map(i => i.id)).toEqual(["u4", "u3", "u2", "u1"]);
 expect(items[0]).toMatchObject({ id: "u4", text: "Latest prompt", replyExcerpt: null, authorLabel: null, automated: false });
 expect(items[1]).toMatchObject({ id: "u3", text: "gitmoot: review PR #10", replyExcerpt: null, automated: true });
 expect(items[2]).toMatchObject({ id: "u2", text: "(Attachment)", replyExcerpt: "Looks good", authorLabel: "Alex" });
 expect(items[3]).toMatchObject({ id: "u1", text: "First multiline prompt", replyExcerpt: "Done with first." });

 expect(agentPromptAge(items[0]!, now)).toBe("now");
 expect(agentPromptAge(items[1]!, now)).toBe("2m");
 expect(agentPromptAge(items[3]!, now)).toBe("1h");
 expect(agentPromptAge({ tsMs: 0 }, now)).toBe("");

 expect(agentPromptSubtitle(items[0]!)).toBe("");
 expect(agentPromptSubtitle(items[1]!)).toBe("Automated");
 expect(agentPromptSubtitle(items[2]!)).toBe("Alex: Looks good");
 expect(agentPromptSubtitle(items[3]!)).toBe("Done with first.");
});

test("nextPreviousMine jumps straight to unrendered loaded prompts and steps past clamped headers without sticking", () => {
 // Unrendered loaded prompt above drawn window -> returned directly in one step.
 expect(nextPreviousMine(["u1", "u2", "u3"], [{ id: "u3", top: 500 }], 400)).toEqual({ id: "u2", drawn: false });
 // No drawn prompts at all -> jumps directly to newest loaded prompt.
 expect(nextPreviousMine(["u1", "u2"], [], 500)).toEqual({ id: "u2", drawn: false });
 // Clamped under floating header (viewTop = 56): excludeId steps strictly earlier and never jumps backward to u2.
 const clamped = [{ id: "u1", top: 10 }, { id: "u2", top: 40 }, { id: "u3", top: 900 }];
 expect(nextPreviousMine(["u1", "u2", "u3"], clamped, 56, "u2")).toEqual({ id: "u1", drawn: true });
 expect(nextPreviousMine(["u1", "u2", "u3"], clamped, 56, "u1")).toBeNull();
 // Older loaded prompt u0 above clamped u1 -> returned immediately.
 expect(nextPreviousMine(["u0", "u1", "u2", "u3"], clamped, 56, "u1")).toEqual({ id: "u0", drawn: false });
});
