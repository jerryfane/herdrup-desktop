import { afterEach, expect, test } from "bun:test";
import { forgetFailedPhotos } from "../src/avatars";
import { rowAvatar, updateRowAvatar } from "../src/faces";
import { Desk, type AvatarPhoto, type Row } from "../src/mygo";
import { FakeDocument, FakeElement } from "./fakeDom";

const G = globalThis as { document?: unknown };
const saved = { document: G.document, avatarImage: Desk.avatarImage };
afterEach(() => {
 G.document = saved.document;
 Desk.avatarImage = saved.avatarImage;
 forgetFailedPhotos();
});

const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

// #1098: a redraw that retries a photo whose first ask failed keeps the initials on screen until
// the photo arrives, rather than blanking them to the loading circle for the whole request.
test("a row's photo retry keeps the initials mounted until the photo arrives", async () => {
 G.document = new FakeDocument();
 forgetFailedPhotos();
 const asks: PromiseWithResolvers<AvatarPhoto>[] = [];
 Desk.avatarImage = () => { const ask = Promise.withResolvers<AvatarPhoto>(); asks.push(ask); return ask.promise; };
 const row: Row = {
  id: "pane-1", title: "Alpha", preview: "", badge: "", tint: 1, initial: "A", starred: false,
  noAccount: false, stale: false, statusSinceUnixMs: 0, account: "", folderID: "",
  // A sha of its own: a loaded photo stays cached for the process, across test files.
  avatar: { kind: "image", sha256: "1098".repeat(16), target: "t-1" },
 };
 const avatar = rowAvatar(row) as unknown as FakeElement;
 expect(avatar.firstElementChild?.classList.contains("loading")).toBe(true);
 asks[0]!.reject(new Error("transient ssh interruption"));
 await settle();
 const tile = avatar.firstElementChild;
 expect(tile?.classList.contains("tile")).toBe(true);

 updateRowAvatar(avatar as unknown as HTMLElement, row);
 expect(asks.length).toBe(2);
 expect(avatar.firstElementChild).toBe(tile);
 // Another redraw while the ask is out asks nothing more and still shows the initials.
 updateRowAvatar(avatar as unknown as HTMLElement, row);
 expect(asks.length).toBe(2);
 expect(avatar.firstElementChild).toBe(tile);

 asks[1]!.resolve({ url: "data:image/png;base64,OK" } as AvatarPhoto);
 await settle();
 const face = avatar.firstElementChild;
 expect(face?.classList.contains("photo")).toBe(true);
 expect(face?.querySelector("img")?.src).toBe("data:image/png;base64,OK");
});
