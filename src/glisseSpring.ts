/**
 * Exact analytical damped harmonic oscillator spring with zero-idle RAF scheduler.
 *
 * Ported from `0kzh/glisse` (`src/internal/spring.ts`),
 * MIT License — Copyright (c) 2026 Kelvin Zhang (full license in `third_party/glisse/LICENSE`).
 * Pure TypeScript, zero React; stops its `requestAnimationFrame` loop as soon as
 * all springs reach rest.
 */

export const SPRING_REST_POSITION = 1e-4;
export const SPRING_REST_VELOCITY = 1e-3;
const MAX_DT_SECONDS = 0.1;

export interface SpringState {
  value: number;
  target: number;
  velocity: number;
  stiffness: number;
  damping: number;
}

export interface Spring {
  readonly value: number;
  readonly target: number;
  readonly velocity: number;
  readonly moving: boolean;
  paint(): void;
  /** Drives toward `target`; snaps immediately if `instant` or reduced motion is active. */
  set(target: number, instant?: boolean, velocity?: number): void;
  tune(stiffness: number, damping: number): void;
  stop(): void;
}

export interface SpringOptions {
  /** Override reduced-motion detection (useful in tests). */
  isReducedMotion?: () => boolean;
}

interface ActiveSpring extends SpringState {
  paint: (value: number) => void;
}

const moving = new Set<ActiveSpring>();
let frame = 0;
let lastTime = 0;

/**
 * Advances a spring analytically by `dt` seconds across critically damped, overdamped,
 * and underdamped regimes. Returns `true` if the spring has reached rest (snapping
 * `value = target` and `velocity = 0`).
 */
export function stepSpring(s: SpringState, dt: number): boolean {
  if (
    !Number.isFinite(s.target) ||
    !Number.isFinite(s.value) ||
    !Number.isFinite(s.velocity) ||
    !Number.isFinite(s.stiffness) ||
    !Number.isFinite(s.damping) ||
    s.stiffness <= 0 ||
    s.damping < 0
  ) {
    s.value = Number.isFinite(s.target) ? s.target : 0;
    s.velocity = 0;
    return true;
  }

  const clampedDt = Number.isFinite(dt) ? Math.min(MAX_DT_SECONDS, Math.max(0, dt)) : 0;
  if (clampedDt > 0) {
    const x = s.value - s.target;
    const v = s.velocity;
    const half = s.damping / 2;
    const discriminant = half * half - s.stiffness;

    if (Math.abs(discriminant) < 1e-4) {
      // Critically damped
      const decay = Math.exp(-half * clampedDt);
      const b = v + half * x;
      s.value = s.target + decay * (x + b * clampedDt);
      s.velocity = decay * (v - half * b * clampedDt);
    } else if (discriminant > 0) {
      // Overdamped
      const root = Math.sqrt(discriminant);
      const r1 = -half + root;
      const r2 = -half - root;
      const a = (v - r2 * x) / (r1 - r2);
      const b = x - a;
      const e1 = Math.exp(r1 * clampedDt);
      const e2 = Math.exp(r2 * clampedDt);
      s.value = s.target + a * e1 + b * e2;
      s.velocity = a * r1 * e1 + b * r2 * e2;
    } else {
      // Underdamped
      const omega = Math.sqrt(-discriminant);
      const decay = Math.exp(-half * clampedDt);
      const cos = Math.cos(omega * clampedDt);
      const sin = Math.sin(omega * clampedDt);
      s.value = s.target + decay * (x * cos + ((v + half * x) / omega) * sin);
      s.velocity = decay * (v * cos - ((half * v + s.stiffness * x) / omega) * sin);
    }
  }

  if (Math.abs(s.value - s.target) < SPRING_REST_POSITION && Math.abs(s.velocity) < SPRING_REST_VELOCITY) {
    s.value = s.target;
    s.velocity = 0;
    return true;
  }
  return false;
}

/** Returns whether reduced motion (or Herdrup's `.holds-still` capture mode) is active. */
export function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.classList?.contains("holds-still")) {
    return true;
  }
  if (typeof matchMedia === "function") {
    try {
      return matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

/** Number of springs currently scheduled in the shared RAF loop (0 when idle). */
export function activeSpringCount(): number {
  return moving.size;
}

function nowMs(): number {
  if (typeof document !== "undefined" && typeof document.timeline?.currentTime === "number") {
    return document.timeline.currentTime;
  }
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function tick(time: number): void {
  frame = 0;
  const dt = Math.min(MAX_DT_SECONDS, Math.max(0, (time - lastTime) / 1000));
  lastTime = time;

  for (const s of [...moving]) {
    if (stepSpring(s, dt)) {
      moving.delete(s);
    }
    s.paint(s.value);
  }

  if (moving.size > 0 && typeof requestAnimationFrame === "function") {
    frame = requestAnimationFrame(tick);
  }
}

function stopLoopIfIdle(): void {
  if (moving.size === 0 && frame && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}

/** Creates a spring bound to the shared zero-idle RAF scheduler. */
export function createSpring(
  initial: number,
  stiffness: number,
  damping: number,
  onUpdate: (value: number) => void,
  options?: SpringOptions,
): Spring {
  const s: ActiveSpring = {
    value: initial,
    target: initial,
    velocity: 0,
    stiffness,
    damping,
    paint: onUpdate,
  };
  const checkReducedMotion = options?.isReducedMotion ?? prefersReducedMotion;

  return {
    get value() {
      return s.value;
    },
    get target() {
      return s.target;
    },
    get velocity() {
      return s.velocity;
    },
    get moving() {
      return moving.has(s);
    },
    paint() {
      onUpdate(s.value);
    },
    set(target: number, instant = false, velocity?: number) {
      s.target = target;
      if (velocity !== undefined) s.velocity = velocity;

      const hidden = typeof document !== "undefined" && document.hidden === true;
      const canAnimate = typeof requestAnimationFrame === "function";

      if (instant || hidden || !canAnimate || checkReducedMotion()) {
        s.value = target;
        s.velocity = 0;
        moving.delete(s);
        stopLoopIfIdle();
        onUpdate(target);
        return;
      }

      if (Math.abs(s.value - s.target) < SPRING_REST_POSITION && Math.abs(s.velocity) < SPRING_REST_VELOCITY) {
        s.value = s.target;
        s.velocity = 0;
        moving.delete(s);
        stopLoopIfIdle();
        onUpdate(target);
        return;
      }

      moving.add(s);
      if (!frame) {
        lastTime = nowMs();
        frame = requestAnimationFrame(tick);
      }
    },
    tune(nextStiffness: number, nextDamping: number) {
      s.stiffness = nextStiffness;
      s.damping = nextDamping;
    },
    stop() {
      moving.delete(s);
      stopLoopIfIdle();
    },
  };
}
