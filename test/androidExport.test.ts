import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { saveChatFile, setChatFileSource, shareChatFile } from "../src/chatFileReader";
import { chatFileFromPath } from "../src/chatFiles";
import { openImageLightbox } from "../src/chatReplyImage";
import { FakeDocument, type FakeElement } from "./fakeDom";

const g = globalThis as { mygo?: unknown; document?: unknown };
const before = { mygo: g.mygo, document: g.document };
let calls: [string, ...unknown[]][] = [];
let refuse = "";
let stat: { size: number } | null = null;

beforeEach(() => {
  calls = [];
  refuse = "";
  stat = null;
  g.mygo = {
    platform: "android",
    callWith: async (method: string, args: unknown[]) => {
      calls.push([method, ...args]);
      if (method === refuse) throw new Error("no space left");
      if (method === "Desk.ChatFileStat") {
        if (!stat) throw new Error("fs_read_range_unsupported");
        return { ...stat, mime: "", version: "v1" };
      }
      if (method === "Desk.ChatFile") return { name: "report.pdf", mime: "", size: 3, dataBase64: "AQID" };
      return method === "Desk.ExportStart" ? "x1" : undefined;
    },
  };
});

afterEach(() => {
  setChatFileSource(null);
  Object.assign(g, before);
});

const written = () => Buffer.concat(calls.filter(c => c[0] === "Desk.ExportWrite").map(c => Buffer.from(String(c[2]), "base64")));

describe("saving in the Android app, whose web view drops downloads", () => {
  for (const share of [false, true]) {
    test(`${share ? "Share" : "Save"} hands over every byte in order`, async () => {
      const bytes = new Uint8Array(2 * 1024 * 1024 + 5).map((_, i) => i * 31 + (i >> 8));
      const file = chatFileFromPath("/work/report.pdf", { paneId: "p1", hostId: "h1" });
      await (share ? shareChatFile : saveChatFile)(file, bytes);
      expect(calls[0]).toEqual(["Desk.ExportStart", "report.pdf"]);
      expect(written().equals(Buffer.from(bytes))).toBe(true);
      expect(calls.at(-1)).toEqual(["Desk.ExportFinish", "x1", share]);
    });
  }

  test("a file the page has not loaded never crosses it", async () => {
    stat = { size: 35_829_709 };
    const file = { ...chatFileFromPath("/work/report.pdf", { paneId: "p1", hostId: "h1" }), viewToken: "v1" };
    await saveChatFile(file);
    await shareChatFile(file);
    expect(calls.filter(c => c[0] !== "Desk.ChatFileStat")).toEqual([
      ["Desk.ExportChatFile", "v1", "/work/report.pdf", "report.pdf", false],
      ["Desk.ExportChatFile", "v1", "/work/report.pdf", "report.pdf", true],
    ]);
  });

  test("a file above the limit says its size and is not fetched", async () => {
    stat = { size: 101 * 1024 * 1024 };
    const file = chatFileFromPath("/work/report.pdf", { paneId: "p1", hostId: "h1" });
    await expect(saveChatFile(file)).rejects.toThrow("(101.0 MB) is too large to save or share here");
    expect(calls.map(c => c[0])).toEqual(["Desk.ChatFileStat"]);
  });

  test("a server that cannot read parts still saves through the page", async () => {
    const file = chatFileFromPath("/work/report.pdf", { paneId: "p1", hostId: "h1" });
    await saveChatFile(file);
    expect([...written()]).toEqual([1, 2, 3]);
    expect(calls.at(-1)).toEqual(["Desk.ExportFinish", "x1", false]);
  });

  test("a write that fails says so and leaves nothing behind", async () => {
    refuse = "Desk.ExportWrite";
    const file = chatFileFromPath("/work/report.pdf", { paneId: "p1", hostId: "h1" });
    await expect(saveChatFile(file, new Uint8Array(3))).rejects.toThrow("no space left");
    expect(calls.map(c => c[0])).toEqual(["Desk.ExportStart", "Desk.ExportWrite", "Desk.ExportCancel"]);
  });

  for (const [kind, image] of [
    ["a reply's picture", { url: "blob:p", blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) }],
    ["an attached picture", { url: "data:image/png;base64,AQID" }],
  ] as const) {
    test(`the picture viewer saves ${kind}`, async () => {
      const doc = new FakeDocument();
      g.document = doc;
      openImageLightbox([{ name: "shot.png", alt: "", thumbSrc: "", loadPreview: async () => image }], 0);
      await Bun.sleep(5);
      const save = (doc.body as unknown as FakeElement).all().find(e => e.getAttribute("aria-label") === "Save image")!;
      expect(save.dispatchEvent(new Event("click", { cancelable: true }))).toBe(false);
      await Bun.sleep(5);
      expect(calls[0]).toEqual(["Desk.ExportStart", "shot.png"]);
      expect([...written()]).toEqual([1, 2, 3]);
      expect(calls.at(-1)).toEqual(["Desk.ExportFinish", "x1", false]);
    });
  }
});
