import { Desk } from "./mygo";
import { blobToBase64 } from "./base64";

const PART_BYTES = 1024 * 1024;

/** Save or share `blob` through the system of a phone, whose web view drops a page's downloads. */
export async function exportFile(blob: Blob, name: string, share: boolean): Promise<void> {
  const id = await Desk.exportStart(name);
  try {
    for (let at = 0; at < blob.size; at += PART_BYTES) {
      await Desk.exportWrite(id, await blobToBase64(blob.slice(at, at + PART_BYTES)));
    }
  } catch (err) {
    void Desk.exportCancel(id).catch(() => {});
    throw err;
  }
  await Desk.exportFinish(id, share);
}
