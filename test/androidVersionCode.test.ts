import { describe, expect, test } from "bun:test";
import { androidVersionCode } from "../scripts/androidVersionCode";

describe("androidVersionCode", () => {
  test("produces strictly increasing Play versionCodes across previews and releases", () => {
    const seq = [
      "0.1.2-preview.1",
      "0.1.2-preview.29",
      "0.1.2-preview.30",
      "0.1.2",
      "0.1.3-preview.1",
      "0.1.3",
      "0.2.0-preview.1",
      "1.0.0-preview.1",
      "1.0.0",
    ].map(androidVersionCode);

    expect(seq[1]).toBe(102029);
    expect(seq[2]).toBe(102030);
    expect(seq[3]).toBe(102999);
    for (let i = 1; i < seq.length; i++) {
      expect(seq[i]).toBeGreaterThan(seq[i - 1]!);
    }
  });

  test("rejects invalid or out-of-range versions", () => {
    expect(() => androidVersionCode("0.1.2-beta.1")).toThrow();
    expect(() => androidVersionCode("0.1.2-preview.999")).toThrow();
    expect(() => androidVersionCode("0.100.0")).toThrow();
  });
});
