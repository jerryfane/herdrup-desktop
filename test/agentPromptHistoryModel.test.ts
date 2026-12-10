import { expect, test } from "bun:test";
import { agentPromptAge, agentPromptSubtitle, buildAgentPromptHistory } from "../src/agentPromptHistoryModel";
import { hasPreviousMine, nextPreviousMine } from "../src/chatJumpMine";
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

test("nextPreviousMine and hasPreviousMine jump straight to unrendered prompts, step past clamped headers, and measure minimally", () => {
 // Unrendered loaded prompt above drawn window -> returned directly in one step.
 expect(nextPreviousMine(["u1", "u2", "u3"], id => (id === "u3" ? 500 : null), 400)).toBe("u2");
 // No drawn prompts at all -> jumps directly to newest loaded prompt.
 expect(nextPreviousMine(["u1", "u2"], () => null, 500)).toBe("u2");
 // Clamped under floating header (viewTop = 56): excludeId steps strictly earlier and never sticks on u2.
 const clamped: Record<string, number> = { u1: 10, u2: 40, u3: 900 };
 const topOf = (id: string) => (id in clamped ? clamped[id]! : null);
 expect(nextPreviousMine(["u1", "u2", "u3"], topOf, 56, "u2")).toBe("u1");
 expect(nextPreviousMine(["u1", "u2", "u3"], topOf, 56, "u1")).toBeNull();
 // Older loaded prompt u0 above clamped u1 -> returned immediately.
 expect(nextPreviousMine(["u0", "u1", "u2", "u3"], topOf, 56, "u1")).toBe("u0");

 // hasPreviousMine measures at most 1 row regardless of transcript length.
 const many = Array.from({ length: 100 }, (_, i) => `u${i}`);
 let reads = 0;
 expect(hasPreviousMine(many, id => { reads++; return id === "u0" ? 50 : 1000; }, 500)).toBe(true);
 expect(reads).toBe(1);
 reads = 0;
 expect(hasPreviousMine(many, () => { reads++; return null; }, 500)).toBe(true);
 expect(reads).toBe(1);
 reads = 0;
 expect(hasPreviousMine(many, () => { reads++; return 100; }, 500, "u0")).toBe(false);
 expect(reads).toBe(0);
});
