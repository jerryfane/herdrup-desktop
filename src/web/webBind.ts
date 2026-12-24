import type { CallOptions, Cancellable } from "mygo-runtime";

/** Plain async function shape of a MyGo-generated service (without `.with(...)`). */
export type PlainService<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Promise<R>
    : T[K];
};

/** Wraps a plain async function as a MyGo Cancellable, honoring AbortSignal if provided. */
export function cancellable<A extends unknown[], R>(fn: (...args: A) => Promise<R>): Cancellable<A, R> {
  const wrapped = ((...args: A) => fn(...args)) as Cancellable<A, R>;
  wrapped.with = (options: CallOptions) => (...args: A) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    }
    if (!signal) return fn(...args);
    return new Promise<R>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
      fn(...args).then(
        value => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        err => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };
  return wrapped;
}

/** Wraps every function property on a browser stub service with `.with(...)` so it matches the generated MyGo client. */
export function cancellableService<T extends object>(service: PlainService<T>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(service)) {
    out[k] = typeof v === "function" ? cancellable(v as (...args: unknown[]) => Promise<unknown>) : v;
  }
  return out as T;
}
