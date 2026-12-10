import { expect, test } from "bun:test";
import { CHAT_POLL_CI_COLD_MAX_AGE_MS, CHAT_POLL_CI_COLD_MS, CHAT_POLL_FAST_MS, CHAT_POLL_IDLE_MS, CHAT_POLL_OWNER_ACTIVE_MS, CHAT_POLL_OWNER_IDLE_MS, CHAT_POLL_OWNER_MS, CHAT_SEND_FOLLOW_MS, ColdCiPollBudget, isRelayRateLimited, selectChatPollDelay } from "../src/chatPoll";

/** Chat reads in a simulated minute after the page's first, each scheduled by selectChatPollDelay. */
function readsInAMinute(guest: boolean, working: (now: number) => boolean, followUntil = 0, sentUsers = 0, shownUsers = (_now: number) => 0, activeWatch = false) {
 let reads = 0;
 for (let now = 0; ;) {
  const pending = followUntil > 0 && shownUsers(now) <= sentUsers;
  now += selectChatPollDelay({ guest, working: working(now), sendPending: pending, followUntil, now, activeWatch });
  if (now > 60_000) return reads;
  reads++;
 }
}

// herdrup ChatModel.waitForPoll (ca284ac App/ChatView.swift:207-213): 3 s while a send waits to
// show or omp works, 30 s otherwise.
test("a guest's chat polls as herdrup's: 3 s while working or a send is pending, else 30 s", () => {
 const at = { guest: true, working: false, sendPending: false, followUntil: 0, now: 0 };
 expect(selectChatPollDelay(at)).toBe(CHAT_POLL_IDLE_MS);
 expect(CHAT_POLL_IDLE_MS).toBe(30_000);
 expect(selectChatPollDelay({ ...at, working: true })).toBe(CHAT_POLL_FAST_MS);
 expect(CHAT_POLL_FAST_MS).toBe(3_000);
 expect(selectChatPollDelay({ ...at, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS })).toBe(CHAT_POLL_FAST_MS);
 // A send unseen past TranscriptOutbox.unseenAfter (60 s) plus one poll no longer keeps it fast.
 expect(CHAT_SEND_FOLLOW_MS).toBe(63_000);
 expect(selectChatPollDelay({ ...at, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS, now: CHAT_SEND_FOLLOW_MS })).toBe(CHAT_POLL_IDLE_MS);
 // Hidden tabs also slow to the idle backstop.
 expect(selectChatPollDelay({ ...at, working: true, hidden: true })).toBe(CHAT_POLL_IDLE_MS);
});

// The relay allows a network 30 guest connects a minute, and every read is one; Go's status poll
// takes 4 more (desk_guest.go guestStatusPoll). Before: a read every 1.5 s, 40 a minute.
test("a guest whose agent is idle reads its chat twice a minute", () => {
 expect(readsInAMinute(true, () => false)).toBe(2);
 expect(readsInAMinute(true, () => true)).toBe(20);
 expect(readsInAMinute(true, () => true) + 4).toBeLessThan(30);
});

test("a guest's send reads fast until the prompt shows, then idles", () => {
 // The prompt shows at 6 s and the agent stays idle: reads at 3 and 6 s, then every 30 s.
 expect(readsInAMinute(true, () => false, CHAT_SEND_FOLLOW_MS, 0, now => now >= 6_000 ? 1 : 0)).toBe(3);
});

test("the owner polls at 1.5 s while working or sending, 7.5 s with active watchers, and 30 s when idle or hidden", () => {
 const at = { guest: false, working: false, sendPending: false, followUntil: 0, now: 0 };
 expect(CHAT_POLL_OWNER_MS).toBe(1_500);
 expect(CHAT_POLL_OWNER_ACTIVE_MS).toBe(7_500);
 expect(CHAT_POLL_OWNER_IDLE_MS).toBe(30_000);
 expect(selectChatPollDelay(at)).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(readsInAMinute(false, () => false)).toBe(2);
 expect(selectChatPollDelay({ ...at, working: true })).toBe(CHAT_POLL_OWNER_MS);
 expect(readsInAMinute(false, () => true)).toBe(40);
 expect(selectChatPollDelay({ ...at, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS })).toBe(CHAT_POLL_OWNER_MS);
 expect(selectChatPollDelay({ ...at, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS, now: CHAT_SEND_FOLLOW_MS })).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(selectChatPollDelay({ ...at, activeWatch: true })).toBe(CHAT_POLL_OWNER_ACTIVE_MS);
 expect(readsInAMinute(false, () => false, 0, 0, () => 0, true)).toBe(8);
 // Hidden or failed reads back off to the idle backstop.
 expect(selectChatPollDelay({ ...at, working: true, hidden: true })).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(selectChatPollDelay({ ...at, activeWatch: true, hidden: true })).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(selectChatPollDelay({ ...at, activeWatch: true, failed: true })).toBe(CHAT_POLL_OWNER_IDLE_MS);
 // A pending send still keeps polling fast even if the previous read failed, until followUntil expires.
 expect(selectChatPollDelay({ ...at, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS, failed: true })).toBe(CHAT_POLL_OWNER_MS);
});

test("the relay's 429 reads as Go words it", () => {
 expect(isRelayRateLimited("The relay is receiving too many connections. Try again shortly.")).toBe(true);
 expect(isRelayRateLimited("The shared machine is busy. Try again shortly.")).toBe(false);
});

test("selectChatPollDelay prioritizes send-follow and working over cold-CI, active watch, and backoff", () => {
 const ownerBase = { guest: false, working: false, sendPending: false, followUntil: 0, now: 0 };
 expect(selectChatPollDelay(ownerBase)).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(selectChatPollDelay({ ...ownerBase, activeWatch: true })).toBe(CHAT_POLL_OWNER_ACTIVE_MS);
 expect(selectChatPollDelay({ ...ownerBase, activeWatch: true, coldCiWatch: true })).toBe(CHAT_POLL_CI_COLD_MS);
 expect(selectChatPollDelay({ ...ownerBase, working: true, coldCiWatch: true })).toBe(CHAT_POLL_OWNER_MS);
 expect(selectChatPollDelay({ ...ownerBase, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS, coldCiWatch: true })).toBe(CHAT_POLL_OWNER_MS);
 expect(selectChatPollDelay({ ...ownerBase, coldCiWatch: true, failed: true })).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(selectChatPollDelay({ ...ownerBase, coldCiWatch: true, hidden: true })).toBe(CHAT_POLL_OWNER_IDLE_MS);

 const guestBase = { guest: true, working: false, sendPending: false, followUntil: 0, now: 0 };
 expect(selectChatPollDelay({ ...guestBase, coldCiWatch: true })).toBe(CHAT_POLL_IDLE_MS);
 expect(selectChatPollDelay({ ...guestBase, ownerScope: false, coldCiWatch: true })).toBe(CHAT_POLL_IDLE_MS);
 expect(selectChatPollDelay({ ...guestBase, working: true })).toBe(CHAT_POLL_FAST_MS);
 expect(selectChatPollDelay({ ...guestBase, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS })).toBe(CHAT_POLL_FAST_MS);
 expect(selectChatPollDelay({ ...guestBase, working: true, hidden: true })).toBe(CHAT_POLL_IDLE_MS);

 // Approved browser owner (guest transport + ownerScope: true): bounded 2.5 s cold-CI follow-up
 // while idle, keeping relay-safe 3 s working/send and 30 s idle/hidden/failed cadences.
 const browserOwnerBase = { ...guestBase, ownerScope: true };
 expect(selectChatPollDelay(browserOwnerBase)).toBe(CHAT_POLL_IDLE_MS);
 expect(selectChatPollDelay({ ...browserOwnerBase, activeWatch: true })).toBe(CHAT_POLL_IDLE_MS);
 expect(selectChatPollDelay({ ...browserOwnerBase, coldCiWatch: true })).toBe(CHAT_POLL_CI_COLD_MS);
 expect(selectChatPollDelay({ ...browserOwnerBase, working: true, coldCiWatch: true })).toBe(CHAT_POLL_FAST_MS);
 expect(selectChatPollDelay({ ...browserOwnerBase, sendPending: true, followUntil: CHAT_SEND_FOLLOW_MS, coldCiWatch: true })).toBe(CHAT_POLL_FAST_MS);
 expect(selectChatPollDelay({ ...browserOwnerBase, coldCiWatch: true, failed: true })).toBe(CHAT_POLL_IDLE_MS);
 expect(selectChatPollDelay({ ...browserOwnerBase, coldCiWatch: true, hidden: true })).toBe(CHAT_POLL_IDLE_MS);
});

test("ColdCiPollBudget bounds provisional state by follow-up reads and wall-clock age, failing closed on unobserved IDs", () => {
 let clock = 1_000;
 const budget = new ColdCiPollBudget(() => clock);

 // Unobserved ID fails closed.
 expect(budget.needsFastPoll(["pr:1"])).toBe(false);
 expect(budget.snapshot(["pr:1"])).toEqual({ checkingIds: [], nextDeadlineAtMs: null });

 // Initial live read marks pr:1 provisional (0 follow-ups used).
 budget.observe(["pr:1"], { countFollowUp: false });
 expect(budget.needsFastPoll(["pr:1"])).toBe(true);
 expect(budget.snapshot(["pr:1"])).toEqual({ checkingIds: ["pr:1"], nextDeadlineAtMs: 1_000 + CHAT_POLL_CI_COLD_MAX_AGE_MS });

 // Manual refresh / wake (countFollowUp: false) does not consume follow-ups.
 clock += 500;
 budget.observe(["pr:1"], { countFollowUp: false });
 expect(budget.snapshot(["pr:1"])).toEqual({ checkingIds: ["pr:1"], nextDeadlineAtMs: 1_000 + CHAT_POLL_CI_COLD_MAX_AGE_MS });

 // Follow-up poll 1 (e.g. working 1.5s or cold_ci 2.5s): still provisional.
 clock += 1_500;
 budget.observe(["pr:1"], { countFollowUp: true });
 expect(budget.snapshot(["pr:1"])).toEqual({ checkingIds: ["pr:1"], nextDeadlineAtMs: 1_000 + CHAT_POLL_CI_COLD_MAX_AGE_MS });

 // Follow-up poll 2: exhausted -> no longer checking and no longer needs fast poll or deadline timer.
 clock += 1_500;
 budget.observe(["pr:1"], { countFollowUp: true });
 expect(budget.needsFastPoll(["pr:1"])).toBe(false);
 expect(budget.snapshot(["pr:1"])).toEqual({ checkingIds: [], nextDeadlineAtMs: null });

 // Same-session refresh never replenishes an exhausted ID, while a brand-new cold ID gets fresh budget.
 const pr2FirstSeen = clock;
 budget.observe(["pr:1", "pr:2"], { countFollowUp: false });
 expect(budget.needsFastPoll(["pr:1", "pr:2"])).toBe(true);
 expect(budget.snapshot(["pr:1", "pr:2"])).toEqual({ checkingIds: ["pr:2"], nextDeadlineAtMs: pr2FirstSeen + CHAT_POLL_CI_COLD_MAX_AGE_MS });

 // A later-arriving cold check pr:3 leaves earliest active deadline at pr:2 until pr:2 expires.
 clock += 3_000;
 const pr3FirstSeen = clock;
 budget.observe(["pr:1", "pr:2", "pr:3"], { countFollowUp: false });
 expect(budget.snapshot(["pr:1", "pr:2", "pr:3"])).toEqual({ checkingIds: ["pr:2", "pr:3"], nextDeadlineAtMs: pr2FirstSeen + CHAT_POLL_CI_COLD_MAX_AGE_MS });

 // Wall-clock cap expires pr:2 even without follow-up poll reads; nextDeadlineAtMs advances to pr:3.
 clock += CHAT_POLL_CI_COLD_MAX_AGE_MS - 3_000;
 expect(budget.snapshot(["pr:1", "pr:2", "pr:3"])).toEqual({ checkingIds: ["pr:3"], nextDeadlineAtMs: pr3FirstSeen + CHAT_POLL_CI_COLD_MAX_AGE_MS });

 // Once pr:3 also expires, snapshot returns empty checkingIds and null deadline.
 clock += 3_000;
 expect(budget.needsFastPoll(["pr:1", "pr:2", "pr:3"])).toBe(false);
 expect(budget.snapshot(["pr:1", "pr:2", "pr:3"])).toEqual({ checkingIds: [], nextDeadlineAtMs: null });

 // Reset (session rollover / agent switch) gives a fresh budget on the next observe.
 budget.reset();
 const resetSeen = clock;
 budget.observe(["pr:1"], { countFollowUp: false });
 expect(budget.snapshot(["pr:1"])).toEqual({ checkingIds: ["pr:1"], nextDeadlineAtMs: resetSeen + CHAT_POLL_CI_COLD_MAX_AGE_MS });
});

test("ColdCiPollBudget.snapshot samples now() once so checkingIds and nextDeadlineAtMs stay atomic at the cutoff", () => {
 let nowCalls = 0;
 let current = 1_000;
 const budget = new ColdCiPollBudget(() => {
  nowCalls++;
  return current;
 });
 budget.observe(["pr:1"], { countFollowUp: false });
 expect(nowCalls).toBe(1);

 current = 1_000 + CHAT_POLL_CI_COLD_MAX_AGE_MS - 1;
 nowCalls = 0;
 const snap = budget.snapshot(["pr:1"]);
 expect(nowCalls).toBe(1);
 expect(snap).toEqual({ checkingIds: ["pr:1"], nextDeadlineAtMs: 1_000 + CHAT_POLL_CI_COLD_MAX_AGE_MS });
 expect(budget.nowMs()).toBe(current);
});
