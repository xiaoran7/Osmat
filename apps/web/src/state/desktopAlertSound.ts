/**
 * Osmat — Lightweight Desktop & Web Alert Sound Synthesizer (`desktopAlertSound.ts`).
 * Lazily creates and unlocks a shared Web Audio `AudioContext` on the first user gesture,
 * honors local quiet hours (including midnight-crossing windows), and synthesizes distinct
 * short chimes for `reply`, `approval`, and `error` alerts.
 * Author: Tanner
 */

export const DEFAULT_QUIET_HOURS_START = '22:00';
export const DEFAULT_QUIET_HOURS_END = '08:00';

export type DesktopAlertSoundKind = 'reply' | 'approval' | 'question' | 'error' | 'test' | 'alert';

export interface QuietHoursPrefs {
  quietHoursEnabled?: boolean;
  quietHoursStart?: string;
  quietHoursEnd?: string;
}

interface ChimeToneStep {
  freqHz: number;
  offsetSec: number;
  durationSec: number;
  peakGain: number;
  wave: OscillatorType;
}

const CHIME_PROFILES: Record<'reply' | 'approval' | 'error', readonly ChimeToneStep[]> = {
  reply: [
    { freqHz: 523.25, offsetSec: 0, durationSec: 0.11, peakGain: 0.12, wave: 'sine' },
    { freqHz: 659.25, offsetSec: 0.09, durationSec: 0.15, peakGain: 0.12, wave: 'sine' },
  ],
  approval: [
    { freqHz: 880, offsetSec: 0, durationSec: 0.09, peakGain: 0.13, wave: 'triangle' },
    { freqHz: 1108.73, offsetSec: 0.1, durationSec: 0.14, peakGain: 0.13, wave: 'triangle' },
  ],
  error: [
    { freqHz: 329.63, offsetSec: 0, durationSec: 0.13, peakGain: 0.14, wave: 'triangle' },
    { freqHz: 261.63, offsetSec: 0.12, durationSec: 0.2, peakGain: 0.14, wave: 'triangle' },
  ],
};

let sharedAudioContext: AudioContext | null = null;
let gestureUnlockBound = false;
let boundGestureHandler: (() => void) | null = null;

function parseClockMinutes(raw: string | undefined, fallback: string): number {
  const tryParse = (value: string | undefined): number | null => {
    if (typeof value !== 'string') return null;
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) return null;
    return hours * 60 + minutes;
  };
  return tryParse(raw) ?? tryParse(fallback) ?? 0;
}

export function isWithinQuietHours(prefs: QuietHoursPrefs | undefined, now: Date = new Date()): boolean {
  if (!prefs?.quietHoursEnabled) return false;
  const start = parseClockMinutes(prefs.quietHoursStart, DEFAULT_QUIET_HOURS_START);
  const end = parseClockMinutes(prefs.quietHoursEnd, DEFAULT_QUIET_HOURS_END);
  if (start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  return start < end
    ? current >= start && current < end
    : current >= start || current < end;
}

function getAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  if (typeof win.AudioContext === 'function') return win.AudioContext;
  if (typeof win.webkitAudioContext === 'function') return win.webkitAudioContext;
  return null;
}

function getOrCreateAudioContext(): AudioContext | null {
  if (sharedAudioContext && sharedAudioContext.state === 'closed') {
    sharedAudioContext = null;
  }
  if (sharedAudioContext) return sharedAudioContext;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    sharedAudioContext = new Ctor();
    return sharedAudioContext;
  } catch {
    return null;
  }
}

function detachGestureUnlock(): void {
  if (!gestureUnlockBound || !boundGestureHandler || typeof window === 'undefined') return;
  if (typeof window.removeEventListener === 'function') {
    window.removeEventListener('pointerdown', boundGestureHandler, true);
    window.removeEventListener('keydown', boundGestureHandler, true);
  }
  gestureUnlockBound = false;
  boundGestureHandler = null;
}

export function ensureDesktopAudioGestureUnlock(): void {
  if (gestureUnlockBound || typeof window === 'undefined') return;
  if (typeof window.addEventListener !== 'function') return;
  const onGesture = () => {
    detachGestureUnlock();
    const ctx = getOrCreateAudioContext();
    if (!ctx || ctx.state !== 'suspended') return;
    try {
      const resumed = ctx.resume();
      if (resumed && typeof resumed.catch === 'function') {
        resumed.catch(() => { /* ignore autoplay policy rejection */ });
      }
    } catch { /* ignore */ }
  };
  gestureUnlockBound = true;
  boundGestureHandler = onGesture;
  window.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
  window.addEventListener('keydown', onGesture, { capture: true, passive: true });
}

function synthesizeChime(ctx: AudioContext, kind: DesktopAlertSoundKind): boolean {
  const profileKey: 'reply' | 'approval' | 'error' =
    kind === 'approval' || kind === 'question' ? 'approval' : kind === 'error' ? 'error' : 'reply';
  const steps = CHIME_PROFILES[profileKey];
  try {
    const baseTime = typeof ctx.currentTime === 'number' ? ctx.currentTime : 0;
    for (const step of steps) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = baseTime + step.offsetSec;
      const end = start + step.durationSec;
      osc.type = step.wave;
      osc.frequency.setValueAtTime(step.freqHz, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(step.peakGain, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}

export function playDesktopAlertSound(
  kind: DesktopAlertSoundKind = 'alert',
  prefs?: QuietHoursPrefs & { soundEnabled?: boolean },
  now?: Date,
): boolean {
  if (typeof window === 'undefined') return false;
  if (prefs?.soundEnabled === false) return false;
  if (isWithinQuietHours(prefs, now)) return false;

  const ctx = getOrCreateAudioContext();
  if (!ctx) return false;

  if (ctx.state !== 'running') {
    ensureDesktopAudioGestureUnlock();
    return false;
  }

  return synthesizeChime(ctx, kind);
}

export function resetDesktopAlertSoundForTest(): void {
  detachGestureUnlock();
  sharedAudioContext = null;
}
