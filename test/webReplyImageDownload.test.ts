// The web desk's chunked reply image download (desk.ts downloadReplyImage): what herdr's
// transcript_image_chunk answers, assembled and checked as the image the first chunk names.
import { expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { downloadReplyImage, type ReplyImageChunk } from "../src/web/desk";
import { HerdrAPIError } from "../src/webguest/errors";

const hex = (bytes: Uint8Array) => [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
const encode = (text: string) => new TextEncoder().encode(text);

/** A server holding text as an image, answering chunks of at most `size` bytes from an offset. */
function serving(text: string, size = 5, sha = hex(sha256(encode(text)))) {
 return (offset: number): ReplyImageChunk => ({
  name: "shot.png", mime: "image/png", size: text.length, sha256: sha, offset,
  data_base64: btoa(text.slice(offset, offset + size)),
 });
}

test("an image read in chunks is the bytes the first chunk's checksum names", async () => {
 const asked: number[] = [];
 const server = serving("hello world");
 const image = await downloadReplyImage(async offset => { asked.push(offset); return server(offset); });
 expect(asked).toEqual([0, 5, 10]);
 expect(image).toEqual({ name: "shot.png", mime: "image/png", size: 11, sha256: hex(sha256(encode("hello world"))), dataBase64: btoa("hello world") });
});

test("an image replaced during the download is read again from the start", async () => {
 const asked: number[] = [];
 let server = serving("hello world");
 const image = await downloadReplyImage(async offset => {
  asked.push(offset);
  if (asked.length === 2) server = serving("HELLO WORLD");
  return server(offset);
 });
 expect(asked).toEqual([0, 5, 0, 5, 10]);
 expect(image.dataBase64).toBe(btoa("HELLO WORLD"));
});

test("bytes that never match their checksum fail after a second read", async () => {
 const asked: number[] = [];
 const server = serving("hello world", 5, hex(sha256(encode("other bytes"))));
 await expect(downloadReplyImage(async offset => { asked.push(offset); return server(offset); })).rejects.toThrow("Image checksum mismatch.");
 expect(asked).toEqual([0, 5, 10, 0, 5, 10]);
});

test("a busy server is asked again; any other refusal fails at once", async () => {
 const server = serving("hi");
 let busy = 1;
 const image = await downloadReplyImage(async offset => {
  if (busy-- > 0) throw new HerdrAPIError("busy", "renderer busy", {});
  return server(offset);
 });
 expect(image.dataBase64).toBe(btoa("hi"));

 let calls = 0;
 await expect(downloadReplyImage(async () => { calls++; throw new HerdrAPIError("not_found", "gone", {}); })).rejects.toThrow("not_found");
 expect(calls).toBe(1);
});
