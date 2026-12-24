import { expect, test } from "bun:test";
import { cancellable, cancellableService } from "../src/web/webBind";

test("cancellable forwards direct and .with(...) calls to the underlying function", async () => {
  const add = cancellable(async (a: number, b: number) => a + b);
  expect(await add(2, 3)).toBe(5);
  expect(await add.with({})(4, 5)).toBe(9);
});

test("cancellableService wraps functions while preserving non-function fields", async () => {
  const svc = cancellableService<{ ping: (x: string) => Promise<string>; label: string }>({
    ping: async (x: string) => `pong:${x}`,
    label: "web",
  });
  expect(svc.label).toBe("web");
  expect(await svc.ping("ok")).toBe("pong:ok");
  expect(await (svc.ping as unknown as { with: (opts: object) => (x: string) => Promise<string> }).with({})("ok")).toBe("pong:ok");
});
