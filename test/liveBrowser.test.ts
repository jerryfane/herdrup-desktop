import { describe, expect, test } from "bun:test";
import { parseAddressInput } from "../src/liveBrowser";

describe("liveBrowser address parsing", () => {
  test("parses localhost:PORT, relative paths, public URLs, and rejects dangerous schemes", () => {
    expect(parseAddressInput("localhost:5173")).toEqual({
      kind: "localhost_port",
      port: 5173,
      path: "/",
    });
    expect(parseAddressInput("http://127.0.0.1:8080/api/status")).toEqual({
      kind: "localhost_port",
      port: 8080,
      path: "/api/status",
    });
    expect(parseAddressInput("/products")).toEqual({
      kind: "relative",
      path: "/products",
    });
    expect(parseAddressInput("https://example.org/docs")).toEqual({
      kind: "public",
      url: "https://example.org/docs",
    });
    expect(parseAddressInput("example.org")).toEqual({
      kind: "public",
      url: "https://example.org",
    });
    expect(parseAddressInput("file:///etc/passwd").kind).toBe("invalid");
    expect(parseAddressInput("javascript:alert(1)").kind).toBe("invalid");
    expect(parseAddressInput("data:text/html,<h1>x</h1>").kind).toBe("invalid");
    expect(parseAddressInput("localhost:99999").kind).toBe("invalid");
  });
});
