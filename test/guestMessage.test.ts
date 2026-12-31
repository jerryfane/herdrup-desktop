import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { buildAgentPromptHistory } from "../src/agentPromptHistoryModel";
import { findPattern, findText } from "../src/chatFind";
import { isMine } from "../src/chatJumpMine";
import { reconcileOutgoing } from "../src/chatPoll";
import { renderGuestMessage } from "../src/guestMessage";
import {
  buildMcpAppNameMap,
  isMcpGuestEntry,
  MCP_LABEL_MARKER,
  MCP_LABEL_MAX_CHARS,
  McpAppNameStore,
  normalizeTranscriptEntry,
  normalizeTranscriptPage,
  parseMcpPrefix,
  parseTranscriptPage,
  promptHeaderSpoken,
  promptSender,
} from "../src/guestMessageModel";
import type { Entry, TranscriptPage } from "../src/interactionModel";

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const pageGlobals: Record<string, unknown> = { document: doc, HTMLElement: FakeElement, HTMLDetailsElement: class {} };
const savedGlobals = Object.fromEntries(Object.keys(pageGlobals).map(k => [k, G[k]]));
beforeAll(() => { Object.assign(G, pageGlobals); });
afterAll(() => {
  for (const [k, v] of Object.entries(savedGlobals)) {
    if (v === undefined) delete G[k];
    else G[k] = v;
  }
});

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const findByClass = (root: HTMLElement, cls: string) =>
  (root as unknown as FakeElement).all().filter(node => node.classList.contains(cls));
const userEntry = (over: Partial<Entry>): Entry => ({ kind: "user", id: "u1", ts_ms: 1_767_179_760_000, text: "Hello", ...over });

describe("transcript entry normalization (both wire forms + legacy MCP label)", () => {
  test("wire form 1: guest without author_via stays HerdrUp guest; author_via mcp stays mcp; unknown author_via is treated as absent", () => {
    const herdrup = normalizeTranscriptEntry(userEntry({ author: "guest", author_name: "Nora", text: "Hi" }));
    expect(herdrup.author).toBe("guest");
    expect(herdrup.author_name).toBe("Nora");
    expect(herdrup.author_via).toBeUndefined();
    expect(isMcpGuestEntry(herdrup)).toBe(false);

    const mcp = normalizeTranscriptEntry(userEntry({ author: "guest", author_name: "Joe", author_via: "mcp", text: "Check Android?" }));
    expect(mcp.author).toBe("guest");
    expect(mcp.author_name).toBe("Joe");
    expect(mcp.author_via).toBe("mcp");
    expect(isMcpGuestEntry(mcp)).toBe(true);

    const unknownVia = normalizeTranscriptEntry(userEntry({ author: "guest", author_name: "Joe", author_via: "telepathy" as unknown as "mcp", text: "Hi" }));
    expect(unknownVia.author).toBe("guest");
    expect(unknownVia.author_name).toBe("Joe");
    expect(unknownVia.author_via).toBeUndefined();
    expect("author_via" in unknownVia).toBe(false);
  });

  test("wire form 2: older server owner entry with '<label> (via MCP): <text>' becomes guest mcp with stripped text", () => {
    const raw: TranscriptPage = {
      after: "c1",
      session_id: "s1",
      entries: [
        userEntry({ id: "u1", author: "owner", text: "  Joe-Orca  (via MCP): Can you check Android?" }),
        userEntry({ id: "u2", author: "owner", text: "Joe (via MCP): Bob (via MCP): First marker wins" }),
        userEntry({ id: "u3", author: "owner", text: "Check the connect page." }),
      ],
    };
    const parsed = parseTranscriptPage(JSON.stringify(raw));
    expect(parsed.entries[0]).toMatchObject({ author: "guest", author_name: "Joe-Orca", author_via: "mcp", text: "Can you check Android?" });
    expect(parsed.entries[1]).toMatchObject({ author: "guest", author_name: "Joe", author_via: "mcp", text: "Bob (via MCP): First marker wins" });
    expect(parsed.entries[2]).toMatchObject({ author: "owner", text: "Check the connect page." });
    expect(parsed.entries[2]!.author_via).toBeUndefined();
  });

  test("label after a line break, >64 chars, or empty/whitespace stays ordinary owner text", () => {
    const afterLF = normalizeTranscriptEntry(userEntry({ author: "owner", text: "First line\nJoe (via MCP): second line" }));
    expect(afterLF.author).toBe("owner");
    expect(afterLF.text).toBe("First line\nJoe (via MCP): second line");

    const afterCRLF = normalizeTranscriptEntry(userEntry({ author: "owner", text: "First line\r\nJoe (via MCP): second line" }));
    expect(afterCRLF.author).toBe("owner");

    const exact64 = "a".repeat(MCP_LABEL_MAX_CHARS);
    expect(parseMcpPrefix(`${exact64}${MCP_LABEL_MARKER}ok`)).toEqual({ label: exact64, text: "ok" });

    const over64 = "a".repeat(MCP_LABEL_MAX_CHARS + 1);
    expect(parseMcpPrefix(`${over64}${MCP_LABEL_MARKER}too long`)).toBeNull();

    const emptyLabel = parseMcpPrefix(`${MCP_LABEL_MARKER}no label`);
    expect(emptyLabel).toBeNull();

    const blankLabel = parseMcpPrefix(`   ${MCP_LABEL_MARKER}spaces only`);
    expect(blankLabel).toBeNull();
  });

  test("non-user entries are never rewritten", () => {
    const reply: Entry = { kind: "reply", id: "r1", ts_ms: 1000, text: "Joe (via MCP): quoted in reply" };
    expect(normalizeTranscriptEntry(reply)).toBe(reply);
  });

  test("downstream consumers (isMine, prompt history, outbox reconcile) see normalized guest entry", () => {
    const page = normalizeTranscriptPage({
      after: "c1",
      session_id: "s1",
      entries: [
        userEntry({ id: "u1", author: "owner", text: "Joe (via MCP): Run the checks", ts_ms: 2000 }),
        { kind: "reply", id: "r1", ts_ms: 2500, text: "All green." },
      ],
    });
    const entry = page.entries[0]!;
    expect(isMine(entry, false)).toBe(false);
    expect(isMine(entry, true)).toBe(false);

    const history = buildAgentPromptHistory(page.entries);
    expect(history).toHaveLength(1);
    expect(history[0]!.authorLabel).toBe("Joe");
    expect(history[0]!.text).toBe("Run the checks");

    // Owner's outgoing prompt with the same text must not be matched by Joe's MCP message.
    const remaining = reconcileOutgoing(
      [{ id: "out1", text: "Run the checks", files: [], guest: "", state: "sent", until: 99999 }],
      new Set(),
      page.entries,
      3000,
    );
    expect(remaining).toHaveLength(1);

    // Nor is a pending send of a guest named like the connection; their own message settles it.
    const joe = [{ id: "out2", text: "Run the checks", files: [], guest: "Joe", state: "sent" as const, until: 99999 }];
    expect(reconcileOutgoing(joe, new Set(), page.entries, 3000)).toHaveLength(1);
    const own = page.entries.map(e => ({ ...e, author_via: undefined }));
    expect(reconcileOutgoing(joe, new Set(), own, 3000)).toHaveLength(0);
  });
});

describe("seeded random test for MCP label parser", () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test("300 seeded random inputs uphold length, newline, first-marker, and trim invariants", () => {
    const rand = mulberry32(0x12312026);
    const alphabet = ["a", "Z", "0", "-", "_", " ", "é", "🦊", ":", "(", ")", "\n", "\r"];
    const pick = (n: number) => Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)]!).join("");

    for (let i = 0; i < 300; i++) {
      const len = Math.floor(rand() * 80);
      const prefix = pick(len);
      const body = pick(Math.floor(rand() * 40)) + (rand() < 0.3 ? `${MCP_LABEL_MARKER}second` : "");
      const withMarker = rand() < 0.8;
      const input = withMarker ? `${prefix}${MCP_LABEL_MARKER}${body}` : prefix + body;
      const parsed = parseMcpPrefix(input);

      const firstIdx = input.indexOf(MCP_LABEL_MARKER);
      if (firstIdx <= 0) {
        expect(parsed).toBeNull();
        continue;
      }
      const rawBefore = input.slice(0, firstIdx);
      const hasBreak = /[\r\n\u2028\u2029]/.test(rawBefore);
      const codePoints = [...rawBefore].length;
      const trimmed = rawBefore.trim();
      if (hasBreak || codePoints < 1 || codePoints > MCP_LABEL_MAX_CHARS || !trimmed) {
        expect(parsed).toBeNull();
      } else {
        expect(parsed).toEqual({ label: trimmed, text: input.slice(firstIdx + MCP_LABEL_MARKER.length) });
      }
    }
  });
});

describe("guest reader vs owner reader and app name resolution", () => {
  const owner = { guest: false as const };
  const guest = { guest: true as const, me: "nora", owner: "Sam" };

  test("owner reader: own messages stay right; guests via HerdrUp and MCP go left", () => {
    expect(promptSender(owner, userEntry({ author: "owner" }))).toBeNull();
    expect(promptSender(owner, userEntry({ author: "guest", author_name: "nora" }))).toEqual({
      name: "nora", via: "via HerdrUp", initial: "N",
    });
    expect(promptSender(owner, userEntry({ author: "guest", author_name: "Joe", author_via: "mcp" }), l => l === "Joe" ? "Orca" : null)).toEqual({
      name: "Joe", via: "via Orca", initial: "J",
    });
    expect(promptSender(owner, userEntry({ author: "guest", author_name: "Joe", author_via: "mcp" }), () => null)).toEqual({
      name: "Joe", via: "via AI app", initial: "J",
    });
  });

  test("guest reader: own messages stay right; owner goes left with name only (no via); other guests go left", () => {
    expect(promptSender(guest, userEntry({ author: "guest", author_name: "nora" }))).toBeNull();
    // An AI app's connection may carry the reader's name: still not the reader's own message.
    expect(promptSender(guest, userEntry({ author: "guest", author_name: "nora", author_via: "mcp" }))).toEqual({
      name: "nora", via: "via AI app", initial: "N",
    });
    expect(promptSender(guest, userEntry({ author: "owner" }))).toEqual({
      name: "Sam", via: null, initial: "S",
    });
    expect(promptSender(guest, userEntry({ author: "guest", author_name: "alex" }))).toEqual({
      name: "alex", via: "via HerdrUp", initial: "A",
    });
    // Guest viewer never resolves owner's MCP app names.
    expect(promptSender(guest, userEntry({ author: "guest", author_name: "Joe", author_via: "mcp" }), () => "Orca")).toEqual({
      name: "Joe", via: "via AI app", initial: "J",
    });
  });

  test("connection list lookup: known, unknown, duplicate-same, and ambiguous", () => {
    const connections = [
      { label: "Joe", clientName: "Orca" },
      { label: "Joe", clientName: "Orca" },
      { label: "Shared", clientName: "Orca" },
      { label: "Shared", clientName: "Claude Desktop" },
      { label: "Nameless", clientName: "" },
    ];

    const map = buildMcpAppNameMap(connections);
    expect(map.get("Joe")).toBe("Orca");
    expect(map.has("joe")).toBe(false); // exact match only
    expect(map.has("Shared")).toBe(false);
    expect(map.has("Nameless")).toBe(false);
  });

  test("McpAppNameStore loads lazily at most once per run, reloads after Shared refresh, and fails silently", async () => {
    let calls = 0;
    let shouldFail = false;
    let data = [{ label: "Joe", clientName: "Orca" }];
    const store = new McpAppNameStore({
      canFetch: () => true,
      fetch: async () => {
        calls++;
        if (shouldFail) throw new Error("network down");
        return data;
      },
    });

    // lookup never triggers a fetch.
    expect(store.lookup("Joe")).toBeNull();
    expect(calls).toBe(0);

    let notified = 0;
    store.subscribe(() => { notified++; });

    // Shared refresh before any chat ever asked does not notify or fetch.
    store.markRefreshNeeded();
    await settle();
    expect(calls).toBe(0);
    expect(notified).toBe(0);

    store.ensureLoaded();
    store.ensureLoaded();
    await settle();
    expect(calls).toBe(1);
    expect(store.lookup("Joe")).toBe("Orca");
    expect(notified).toBe(1);

    // Calling ensureLoaded again does not re-fetch.
    store.ensureLoaded();
    await settle();
    expect(calls).toBe(1);

    // Shared list refresh marks stale; next ensureLoaded fetches once more.
    data = [{ label: "Joe", clientName: "Cursor" }];
    store.markRefreshNeeded();
    store.ensureLoaded();
    await settle();
    expect(calls).toBe(2);
    expect(store.lookup("Joe")).toBe("Cursor");

    // Failure is silent and does not retry until next Shared refresh.
    shouldFail = true;
    store.markRefreshNeeded();
    store.ensureLoaded();
    await settle();
    expect(calls).toBe(3);
    store.ensureLoaded();
    await settle();
    expect(calls).toBe(3);
  });
});

describe("guest bubble DOM: hostile names, accessibility, fold/unfold, Find integration", () => {
  test("hostile sender name stays plain text and header reads as 'Name, via App, Time'", () => {
    const hostile = `<img src=x onerror="alert(1)"><b>boom</b>`;
    const article = document.createElement("article");
    article.className = "chat-message user";
    const sender = promptSender({ guest: false }, userEntry({ author: "guest", author_name: hostile, author_via: "mcp" }), () => "Orca")!;
    renderGuestMessage(article, {
      entry: userEntry({ author: "guest", author_name: hostile, author_via: "mcp", text: "Hi there" }),
      sender,
      caption: "Hi there",
      unfolded: new Set(),
    });

    const meta = findByClass(article, "chat-guest-meta")[0]!;
    const bold = meta.children[0]!;
    expect(bold.textContent).toBe(hostile);
    expect(bold.children).toHaveLength(0);
    expect(promptHeaderSpoken({ name: "Joe", via: "via Orca" }, "12:16")).toBe("Joe, via Orca, 12:16");
    expect(promptHeaderSpoken({ name: "Sam", via: null }, "12:16")).toBe("Sam, 12:16");
    // Rendered meta text includes accessible commas between name, via, and time.
    expect(meta.text()).toContain(`${hostile}, via Orca, `);
  });

  test("long message folds with Show more / Show less, preserves line breaks when opened, and unfolds on beforematch", () => {
    const longText = [
      "Quick check on the quality bar before we show the new connect page publicly.",
      "",
      "Please don't release anything that isn't solid on security and speed. The experience comes first.",
      "",
      "1. Setting it up feels effortless: one link, no terminal.",
      "2. Every error says what to do next.",
      "3. Send me the hidden needle when it's ready to test.",
    ].join("\n");
    const unfolded = new Set<string>();
    const article = document.createElement("article");
    article.className = "chat-message user";
    renderGuestMessage(article, {
      entry: userEntry({ id: "u-long", author: "guest", author_name: "Joe", author_via: "mcp", text: longText }),
      sender: { name: "Joe", via: "via Orca", initial: "J" },
      caption: longText,
      unfolded,
    });

    const bubble = findByClass(article, "chat-guest-bubble")[0]!;
    const preview = findByClass(article, "chat-agent-preview")[0]!;
    const whole = findByClass(article, "chat-guest-whole")[0]!;
    const toggle = findByClass(article, "chat-agent-more")[0]!;

    expect(bubble.dataset.folded).toBe("true");
    expect(preview.hidden).toBe(false);
    expect(whole.hidden).toBe(true);
    expect(toggle.hidden).toBe(false);
    expect(toggle.textContent).toBe("Show more");
    expect(preview.textContent.endsWith("…")).toBe(true);

    // Clicking Show more unfolds and keeps line breaks intact.
    toggle.click();
    expect(bubble.dataset.folded).toBe("false");
    expect(whole.hidden).toBe(false);
    expect(preview.hidden).toBe(true);
    expect(toggle.textContent).toBe("Show less");
    expect(whole.text()).toBe(longText);
    expect(whole.text()).toContain("\n\n1. Setting it up");

    // Clicking Show less folds again.
    toggle.click();
    expect(bubble.dataset.folded).toBe("true");
    expect(whole.hidden).toBe(true);
    expect(toggle.textContent).toBe("Show more");

    // Find-in-chat searches the full hidden text (skipping the folded preview) and beforematch unfolds.
    const searched = findText(article).text;
    expect(findPattern("hidden needle").test(searched)).toBe(true);
    expect([...searched.matchAll(findPattern("Quick check"))]).toHaveLength(1);
    whole.dispatchEvent(new Event("beforematch", { bubbles: true }));
    expect(bubble.dataset.folded).toBe("false");
    expect(whole.hidden).toBe(false);
    expect(unfolded.has("guest:u-long")).toBe(true);
  });

  test("short message does not fold and attachments remain visible inside the stack", () => {
    const article = document.createElement("article");
    article.className = "chat-message user";
    const att = document.createElement("div");
    att.className = "chat-attachments";
    renderGuestMessage(article, {
      entry: userEntry({ id: "u-short", author: "guest", author_name: "Joe", author_via: "mcp", text: "Can you also check it on Android?" }),
      sender: { name: "Joe", via: "via Orca", initial: "J" },
      caption: "Can you also check it on Android?",
      attachments: att,
      unfolded: new Set(),
    });

    const bubble = findByClass(article, "chat-guest-bubble")[0]!;
    const toggle = findByClass(article, "chat-agent-more")[0]!;
    expect(bubble.dataset.folded).toBe("false");
    expect(toggle.hidden).toBe(true);
    expect(findByClass(article, "chat-attachments")).toHaveLength(1);
  });
});
