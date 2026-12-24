import { expect, test } from "bun:test";
import { cancellable, cancellableService } from "../src/web/webBind";

test("cancellable forwards arguments and honors AbortSignal before and during a call", async () => {
  const add = cancellable(async (a: number, b: number) => a + b);
  expect(await add(2, 3)).toBe(5);
  expect(await add.with({})(4, 5)).toBe(9);

  const pre = new AbortController();
  pre.abort(new Error("already cancelled"));
  await expect(add.with({ signal: pre.signal })(1, 2)).rejects.toThrow("already cancelled");

  let resolvePending!: (value: string) => void;
  const slow = cancellable(() => new Promise<string>(resolve => { resolvePending = resolve; }));
  const inflight = new AbortController();
  const pending = slow.with({ signal: inflight.signal })();
  inflight.abort(new Error("cancelled mid-flight"));
  await expect(pending).rejects.toThrow("cancelled mid-flight");
  resolvePending("late");
});

test("cancellableService wraps functions while preserving non-function fields", async () => {
  const svc = cancellableService<{ ping: (x: string) => Promise<string>; label: string }>({
    ping: async (x: string) => `pong:${x}`,
    label: "web",
  });
  expect(svc.label).toBe("web");
  expect(await svc.ping("ok")).toBe("pong:ok");
  expect(typeof (svc.ping as unknown as { with: unknown }).with).toBe("function");
});
