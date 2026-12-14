/**
 * Osmat v2.5.0 — Interaction Physics, Gesture Disambiguation, Spring Solver & Hover Intent (`interactionPhysics.ts`).
 * Covers:
 * - Touch Slop & Gesture Disambiguation FSM (`idle | pending_slop | horizontal | vertical | cancelled`)
 * - Hysteresis Latch (`createHysteresisLatch`)
 * - Hyperbolic Rubber-Banding (`applyRubberBand`)
 * - Velocity Continuity Ring Buffer (`VelocityTracker`)
 * - Interruptible Damped Harmonic Spring Animator (`SpringAnimator`)
 * - Steering-Law Hover Intent (`useHoverIntent`)
 * - Semantic Tactile / Haptic Feedback (`triggerTactileFeedback`)
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { getCachedHapticsEnabled } from '../state/uiPreferences';

export type TactileKind = 'tick' | 'light' | 'confirm' | 'warning' | 'reject';

interface NativeHapticBridge {
  performHaptic?: (kind: string) => void;
}

const VIBRATE_PATTERNS: Record<TactileKind, number | number[]> = {
  tick: 6,
  light: 10,
  confirm: 16,
  warning: [12, 36, 12],
  reject: [18, 30, 18],
};

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function triggerTactileFeedback(kind: TactileKind = 'tick'): void {
  if (typeof window === 'undefined') return;
  try {
    if (!getCachedHapticsEnabled()) return;
    const bridge = (window as unknown as { OsmatAndroidBridge?: NativeHapticBridge }).OsmatAndroidBridge;
    if (bridge?.performHaptic) {
      const mapped = kind === 'confirm' || kind === 'reject' ? 'confirm' : kind === 'light' ? 'light' : 'tick';
      bridge.performHaptic(mapped);
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(VIBRATE_PATTERNS[kind]);
    }
  } catch { /* ignore unsupported haptic engines */ }
}

/**
 * Apple/iOS hyperbolic rubber-band damping: resists motion smoothly past boundaries
 * without hard-wall clipping. `offset` is distance past boundary (signed).
 */
export function applyRubberBand(offset: number, dimension = 240, constant = 0.55): number {
  if (offset === 0 || dimension <= 0) return 0;
  const sign = offset < 0 ? -1 : 1;
  const abs = Math.abs(offset);
  const damped = (constant * abs * dimension) / (dimension + constant * abs);
  return sign * damped;
}

/**
 * Dual-threshold hysteresis latch: prevents flicker around a single threshold
 * (e.g. header scroll elevation, auto-follow bottom lock, composer fold).
 */
export function createHysteresisLatch(enterAt: number, exitAt: number, initial = false) {
  let engaged = initial;
  const ascending = enterAt >= exitAt;
  return {
    get state(): boolean {
      return engaged;
    },
    update(value: number): boolean {
      if (ascending) {
        if (!engaged && value >= enterAt) engaged = true;
        else if (engaged && value <= exitAt) engaged = false;
      } else {
        if (!engaged && value <= enterAt) engaged = true;
        else if (engaged && value >= exitAt) engaged = false;
      }
      return engaged;
    },
    reset(next = initial): void {
      engaged = next;
    },
  };
}

export type GestureAxisLock = 'idle' | 'pending_slop' | 'horizontal' | 'vertical' | 'cancelled';

export interface GestureSample {
  x: number;
  y: number;
  dx: number;
  dy: number;
  axis: GestureAxisLock;
}

/**
 * Finite-state touch-slop & directional gesture disambiguator.
 * Requires movement past `slopPx` before committing to `horizontal` or `vertical`,
 * preventing accidental drawer/sheet drags during normal vertical scrolling.
 */
export class GestureDisambiguator {
  private state: GestureAxisLock = 'idle';
  private startX = 0;
  private startY = 0;
  private readonly slopPx: number;
  private readonly biasRatio: number;

  constructor(options?: { slopPx?: number; biasRatio?: number }) {
    this.slopPx = options?.slopPx ?? 10;
    this.biasRatio = options?.biasRatio ?? 1.3;
  }

  get axis(): GestureAxisLock {
    return this.state;
  }

  begin(x: number, y: number): void {
    this.startX = x;
    this.startY = y;
    this.state = 'pending_slop';
  }

  move(x: number, y: number): GestureSample {
    const dx = x - this.startX;
    const dy = y - this.startY;
    if (this.state === 'pending_slop') {
      const dist = Math.hypot(dx, dy);
      if (dist >= this.slopPx) {
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        if (ax > ay * this.biasRatio) this.state = 'horizontal';
        else if (ay > ax * this.biasRatio) this.state = 'vertical';
        else this.state = ax >= ay ? 'horizontal' : 'vertical';
      }
    }
    return { x, y, dx, dy, axis: this.state };
  }

  cancel(): void {
    this.state = 'cancelled';
  }

  reset(): void {
    this.state = 'idle';
    this.startX = 0;
    this.startY = 0;
  }
}

/**
 * Sliding-window pointer velocity estimator (px/ms) for velocity continuity on release.
 */
export class VelocityTracker {
  private samples: Array<{ pos: number; t: number }> = [];
  private readonly windowMs: number;

  constructor(windowMs = 100) {
    this.windowMs = windowMs;
  }

  reset(initialPos?: number, now = performance.now()): void {
    this.samples = initialPos === undefined ? [] : [{ pos: initialPos, t: now }];
  }

  add(pos: number, now = performance.now()): void {
    this.samples.push({ pos, t: now });
    const cutoff = now - this.windowMs;
    while (this.samples.length > 2 && this.samples[0]!.t < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length > 16) {
      this.samples.splice(0, this.samples.length - 16);
    }
  }

  /** Returns velocity in px/ms, returning 0 if pointer rested > 80ms before lift. */
  velocity(now = performance.now()): number {
    if (this.samples.length < 2) return 0;
    const last = this.samples[this.samples.length - 1]!;
    if (now - last.t > 80) return 0;
    const first = this.samples[0]!;
    const dt = last.t - first.t;
    if (dt < 4) return 0;
    return (last.pos - first.pos) / dt;
  }
}

export interface SpringConfig {
  stiffness?: number;
  damping?: number;
  mass?: number;
  precision?: number;
}

/**
 * Interruptible physics-based damped harmonic oscillator.
 * Preserves live position & velocity when retargeted or grabbed mid-flight.
 */
export class SpringAnimator {
  private value = 0;
  private velocity = 0; // px/sec
  private target = 0;
  private rafId: number | null = null;
  private lastTs = 0;
  private readonly stiffness: number;
  private readonly damping: number;
  private readonly mass: number;
  private readonly precision: number;

  constructor(config?: SpringConfig) {
    this.stiffness = config?.stiffness ?? 340;
    this.damping = config?.damping ?? 30;
    this.mass = config?.mass ?? 1;
    this.precision = config?.precision ?? 0.35;
  }

  get current(): number {
    return this.value;
  }

  get isRunning(): boolean {
    return this.rafId !== null;
  }

  /** Interrupt mid-flight while retaining current position for direct finger takeover. */
  stop(): number {
    if (this.rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.velocity = 0;
    return this.value;
  }

  /** Advance one bounded timestep (pure math, unit-testable without DOM). */
  step(dtSec: number): boolean {
    const dt = Math.min(0.032, Math.max(0.001, dtSec));
    const displacement = this.value - this.target;
    const springForce = -this.stiffness * displacement;
    const damperForce = -this.damping * this.velocity;
    const accel = (springForce + damperForce) / this.mass;
    this.velocity += accel * dt;
    this.value += this.velocity * dt;

    const settled =
      Math.abs(this.value - this.target) <= this.precision &&
      Math.abs(this.velocity) <= this.precision * 10;
    if (settled) {
      this.value = this.target;
      this.velocity = 0;
      return true;
    }
    return false;
  }

  animateTo(params: {
    from?: number;
    to: number;
    initialVelocityPxPerMs?: number;
    onFrame: (value: number) => void;
    onComplete?: () => void;
  }): void {
    if (this.rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (params.from !== undefined) this.value = params.from;
    this.target = params.to;
    if (params.initialVelocityPxPerMs !== undefined) {
      this.velocity = params.initialVelocityPxPerMs * 1000;
    }

    if (typeof window === 'undefined' || prefersReducedMotion()) {
      this.value = this.target;
      this.velocity = 0;
      params.onFrame(this.value);
      params.onComplete?.();
      return;
    }

    this.lastTs = performance.now();
    const tick = (now: number) => {
      const dtSec = (now - this.lastTs) / 1000;
      this.lastTs = now;
      const done = this.step(dtSec);
      params.onFrame(this.value);
      if (done) {
        this.rafId = null;
        params.onComplete?.();
        return;
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }
}

/**
 * Steering-Law Hover Intent hook:
 * - Delays hover open so casual mouse traversal doesn't flicker tooltips
 * - Keeps tooltip open during brief pointer exit to let user cross into the popover
 * - Click / keyboard focus toggles immediately (zero mouse-only dependency)
 */
export function useHoverIntent(options?: { openDelayMs?: number; closeDelayMs?: number }) {
  const openDelay = options?.openDelayMs ?? 150;
  const closeDelay = options?.closeDelayMs ?? 220;
  const [open, setOpen] = useState(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const scheduleOpen = useCallback(() => {
    clearTimers();
    if (open) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setOpen(true);
    }, openDelay);
  }, [clearTimers, open, openDelay]);

  const scheduleClose = useCallback(() => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, closeDelay);
  }, [clearTimers, closeDelay]);

  const openImmediately = useCallback(() => {
    clearTimers();
    setOpen(true);
  }, [clearTimers]);

  const closeImmediately = useCallback(() => {
    clearTimers();
    setOpen(false);
  }, [clearTimers]);

  const toggleImmediately = useCallback(() => {
    clearTimers();
    setOpen((prev) => !prev);
  }, [clearTimers]);

  return {
    open,
    setOpen,
    scheduleOpen,
    scheduleClose,
    openImmediately,
    closeImmediately,
    toggleImmediately,
  };
}
