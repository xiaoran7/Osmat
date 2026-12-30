/**
 * Pure Runner-Tunneled Remote Desktop Input Mapping, Touch Gesture State Machine & HUD Formatting (`remoteDesktopInput.ts`).
 * Extracted from `RemoteDesktopStage.tsx` for strict single-file hygiene and direct unit testing.
 * Author: Tanner
 */

import type { RunnerDesktopInputPayload } from './remoteDesktopClient';

export type RunnerMouseButton = 'left' | 'right' | 'middle';
export type VirtualMouseAction = 'left' | 'right' | 'double' | 'up' | 'down';
export type TouchGestureMode = 'scroll' | 'direct' | 'trackpad';
export type RemoteQualityPreset = 'smooth' | 'hd';

const BARE_MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);
const IGNORED_COMPOSITION_KEYS = new Set(['Unidentified', 'Process', 'Dead', 'AltGraph']);
const RUNNER_SUPPORTED_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Esc',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
  ' ',
]);
const RUNNER_FKEY_RE = /^F(?:[1-9]|1[0-2])$/;
const RUNNER_CODE_KEY_RE = /^Key[A-Z]$/;
const RUNNER_CODE_DIGIT_RE = /^Digit[0-9]$/;
const RUNNER_ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;

export function isBareModifierKey(key: string): boolean {
  return BARE_MODIFIER_KEYS.has(key);
}

function isRunnerSupportedKey(key: string, code: string): boolean {
  if (RUNNER_SUPPORTED_KEYS.has(key)) return true;
  const trimmedCode = code.trim();
  if (RUNNER_FKEY_RE.test(key) || RUNNER_FKEY_RE.test(trimmedCode)) return true;
  if (RUNNER_CODE_KEY_RE.test(trimmedCode) || RUNNER_CODE_DIGIT_RE.test(trimmedCode)) return true;
  return RUNNER_ASCII_ALNUM_RE.test(key);
}

export interface CanvasKeyEventLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function isCanvasFocusReleaseShortcut(event: CanvasKeyEventLike): boolean {
  return (
    event.key === 'Escape' &&
    event.ctrlKey &&
    event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}

export function buildCanvasKeyInputPayload(event: CanvasKeyEventLike): RunnerDesktopInputPayload | null {
  if (
    !event.key ||
    event.isComposing ||
    event.keyCode === 229 ||
    IGNORED_COMPOSITION_KEYS.has(event.key) ||
    isBareModifierKey(event.key)
  ) {
    return null;
  }
  const isShiftSpace = event.shiftKey && (event.key === ' ' || event.code === 'Space');
  const isPrintable = event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey && !isShiftSpace;
  if (isPrintable) {
    return { kind: 'text', text: event.key };
  }
  if (!isRunnerSupportedKey(event.key, event.code)) {
    return null;
  }
  return {
    kind: 'key',
    key: event.key,
    code: event.code,
    state: 'press',
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
    meta: event.metaKey,
  };
}

export function isImeComposingEnterEvent(
  event: { key: string; isComposing?: boolean; keyCode?: number; timeStamp?: number },
  composing: boolean,
  lastCompositionEndTs: number | null,
): boolean {
  if (event.key !== 'Enter') return false;
  if (event.isComposing || composing || event.keyCode === 229) return true;
  return (
    lastCompositionEndTs !== null &&
    typeof event.timeStamp === 'number' &&
    Math.abs(event.timeStamp - lastCompositionEndTs) < 50
  );
}

export const WHEEL_DELTA_LINE_UNITS = 40;
export const WHEEL_DELTA_PAGE_UNITS = 360;
export const WHEEL_DELTA_PAGE_MAX = 1200;

export interface WheelDeltaEventLike {
  deltaX: number;
  deltaY: number;
  deltaMode?: number;
  ctrlKey?: boolean;
}

export function shouldForwardDesktopWheelEvent(event: Pick<WheelDeltaEventLike, 'ctrlKey'>): boolean {
  return !event.ctrlKey;
}

export function normalizeWheelAxisDelta(delta: number, deltaMode = 0): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  let scaled: number;
  if (deltaMode === 1) {
    scaled = -Math.round(delta * WHEEL_DELTA_LINE_UNITS);
  } else if (deltaMode === 2) {
    const raw = -Math.round(delta * WHEEL_DELTA_PAGE_UNITS);
    scaled = Math.max(-WHEEL_DELTA_PAGE_MAX, Math.min(WHEEL_DELTA_PAGE_MAX, raw));
  } else {
    scaled = -Math.round(delta);
  }
  return scaled === 0 ? 0 : scaled;
}

export function normalizeWheelEventDeltas(event: WheelDeltaEventLike): { deltaX: number; deltaY: number } {
  const mode = event.deltaMode ?? 0;
  return {
    deltaX: normalizeWheelAxisDelta(event.deltaX, mode),
    deltaY: normalizeWheelAxisDelta(event.deltaY, mode),
  };
}

export interface PendingDesktopWheel {
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
}

export function coalesceDesktopWheel(
  pending: PendingDesktopWheel | null,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
): PendingDesktopWheel {
  if (!pending) return { x, y, deltaX, deltaY };
  return {
    x,
    y,
    deltaX: pending.deltaX + deltaX,
    deltaY: pending.deltaY + deltaY,
  };
}

export interface PendingStageWheel {
  hwnd: number | null;
  epoch: number;
  payload: RunnerDesktopInputPayload;
}

export function coalesceStageWheelInput(
  pending: PendingStageWheel | null,
  input: RunnerDesktopInputPayload,
  hwnd: number | null,
  epoch: number,
): { entry: PendingStageWheel; merged: boolean } {
  const dx = input.delta_x ?? 0;
  const dy = input.delta_y ?? 0;
  if (pending && pending.hwnd === hwnd && pending.epoch === epoch) {
    pending.payload = {
      ...pending.payload,
      x: input.x ?? pending.payload.x,
      y: input.y ?? pending.payload.y,
      delta_x: (pending.payload.delta_x ?? 0) + dx,
      delta_y: (pending.payload.delta_y ?? 0) + dy,
    };
    return { entry: pending, merged: true };
  }
  return {
    entry: {
      hwnd,
      epoch,
      payload: { ...input, delta_x: dx, delta_y: dy },
    },
    merged: false,
  };
}

export function mapDomButtonToRunner(domButton: number): RunnerMouseButton {
  if (domButton === 2) return 'right';
  if (domButton === 1) return 'middle';
  return 'left';
}

export interface TouchGestureState {
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  directPressed: boolean;
}

export type TouchGestureAction =
  | { kind: 'scroll'; clientX: number; clientY: number; deltaX: number; deltaY: number }
  | { kind: 'mouse_client'; clientX: number; clientY: number; phase: 'down' | 'move' | 'up' | 'click'; button: RunnerMouseButton }
  | { kind: 'mouse_norm'; x: number; y: number; phase: 'move' | 'click'; button: RunnerMouseButton };

export function createTouchGestureState(clientX = 0, clientY = 0): TouchGestureState {
  return {
    startX: clientX,
    startY: clientY,
    lastX: clientX,
    lastY: clientY,
    moved: false,
    directPressed: false,
  };
}

export function clampTrackpadNorm(
  current: { x: number; y: number },
  dxPx: number,
  dyPx: number,
  surface: { width: number; height: number },
  sensitivity = 1.45,
): { x: number; y: number } {
  const w = Math.max(120, surface.width);
  const h = Math.max(120, surface.height);
  return {
    x: Math.max(0, Math.min(1, current.x + (dxPx * sensitivity) / w)),
    y: Math.max(0, Math.min(1, current.y + (dyPx * sensitivity) / h)),
  };
}

/**
 * Advances single-finger touch movement and produces ordered Runner-tunneled actions.
 * In `direct` mode, guarantees a MouseDown precedes the first Move drag.
 */
export function advanceTouchMove(
  state: TouchGestureState,
  clientX: number,
  clientY: number,
  gestureMode: TouchGestureMode,
  trackpadNorm: { x: number; y: number },
  surfaceSize: { width: number; height: number },
  moveThresholdPx = 6,
): { actions: TouchGestureAction[]; nextTrackpadNorm: { x: number; y: number } } {
  if (Math.hypot(clientX - state.startX, clientY - state.startY) > moveThresholdPx) {
    state.moved = true;
  }
  if (gestureMode === 'scroll' && !state.moved) {
    return { actions: [], nextTrackpadNorm: trackpadNorm };
  }

  const dx = clientX - state.lastX;
  const dy = clientY - state.lastY;
  state.lastX = clientX;
  state.lastY = clientY;

  if (gestureMode === 'scroll') {
    return {
      actions: [
        {
          kind: 'scroll',
          clientX: state.startX,
          clientY: state.startY,
          deltaX: Math.round(dx * 2),
          deltaY: Math.round(dy * 2.5),
        },
      ],
      nextTrackpadNorm: trackpadNorm,
    };
  }

  if (gestureMode === 'trackpad') {
    const nextPt = clampTrackpadNorm(trackpadNorm, dx, dy, surfaceSize);
    return {
      actions: [
        {
          kind: 'mouse_norm',
          x: nextPt.x,
          y: nextPt.y,
          phase: 'move',
          button: 'left',
        },
      ],
      nextTrackpadNorm: nextPt,
    };
  }

  const actions: TouchGestureAction[] = [];
  if (state.moved) {
    if (!state.directPressed) {
      state.directPressed = true;
      actions.push({
        kind: 'mouse_client',
        clientX: state.startX,
        clientY: state.startY,
        phase: 'down',
        button: 'left',
      });
    }
    actions.push({
      kind: 'mouse_client',
      clientX,
      clientY,
      phase: 'move',
      button: 'left',
    });
  }
  return { actions, nextTrackpadNorm: trackpadNorm };
}

/**
 * Completes or cancels a touch gesture. Guarantees any pressed `direct` drag receives MouseUp.
 */
export function finishTouchGesture(
  state: TouchGestureState,
  clientX: number,
  clientY: number,
  gestureMode: TouchGestureMode,
  trackpadNorm: { x: number; y: number },
  cancelled = false,
): TouchGestureAction[] {
  if (state.directPressed) {
    state.directPressed = false;
    return [
      {
        kind: 'mouse_client',
        clientX,
        clientY,
        phase: 'up',
        button: 'left',
      },
    ];
  }
  if (cancelled || state.moved) return [];
  if (gestureMode === 'trackpad') {
    return [
      { kind: 'mouse_norm', x: trackpadNorm.x, y: trackpadNorm.y, phase: 'click', button: 'left' },
    ];
  }
  return [
    { kind: 'mouse_client', clientX, clientY, phase: 'click', button: 'left' },
  ];
}

export const IDLE_BACKOFF_STEPS_MS = [1500, 2500, 3000] as const;

export function computeIdleBackoffMs(idleStreak: number): number {
  const idx = Math.max(0, Math.min(IDLE_BACKOFF_STEPS_MS.length - 1, Math.floor(idleStreak) - 1));
  return IDLE_BACKOFF_STEPS_MS[idx]!;
}

export function computeCaptureLoopDelay(
  unchanged: boolean,
  decodeFailed: boolean,
  elapsedMs: number,
  idleStreak: number,
  inputAckedDuringCapture: boolean,
): { nextIdleStreak: number; delayMs: number } {
  if (unchanged && !decodeFailed) {
    if (inputAckedDuringCapture) {
      return { nextIdleStreak: 0, delayMs: 0 };
    }
    const nextIdleStreak = idleStreak + 1;
    return { nextIdleStreak, delayMs: computeIdleBackoffMs(nextIdleStreak) };
  }
  return {
    nextIdleStreak: 0,
    delayMs: decodeFailed ? 60 : Math.max(60, Math.min(220, Math.round(elapsedMs * 0.45))),
  };
}

export function pruneAndComputeHudFps(
  timestamps: readonly number[],
  now: number,
  didDraw: boolean,
  windowMs = 2000,
): { timestamps: number[]; fps: number } {
  const next = timestamps.filter((t) => now - t <= windowMs);
  if (didDraw) next.push(now);
  const fps = Math.round(next.length / (windowMs / 1000));
  return { timestamps: next, fps };
}

export interface ContainRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PendingTouchDispatch {
  wheelDeltaX: number;
  wheelDeltaY: number;
  wheelClient: { clientX: number; clientY: number } | null;
  moveNorm: { x: number; y: number } | null;
  moveClient: { clientX: number; clientY: number; button: RunnerMouseButton } | null;
}

export function computeContainContentRect(
  box: ContainRect,
  contentWidth: number,
  contentHeight: number,
): ContainRect | null {
  if (box.width <= 0 || box.height <= 0) return null;
  if (contentWidth <= 0 || contentHeight <= 0) {
    return { left: box.left, top: box.top, width: box.width, height: box.height };
  }
  const boxAspect = box.width / box.height;
  const contentAspect = contentWidth / contentHeight;
  if (contentAspect > boxAspect) {
    const height = box.width / contentAspect;
    return {
      left: box.left,
      top: box.top + (box.height - height) / 2,
      width: box.width,
      height,
    };
  }
  const width = box.height * contentAspect;
  return {
    left: box.left + (box.width - width) / 2,
    top: box.top,
    width,
    height: box.height,
  };
}

export function mapClientToContainNorm(
  clientX: number,
  clientY: number,
  box: ContainRect,
  contentWidth: number,
  contentHeight: number,
): { x: number; y: number } | null {
  const rect = computeContainContentRect(box, contentWidth, contentHeight);
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
    y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
  };
}

export function createPendingTouchDispatch(): PendingTouchDispatch {
  return {
    wheelDeltaX: 0,
    wheelDeltaY: 0,
    wheelClient: null,
    moveNorm: null,
    moveClient: null,
  };
}

export function hasPendingTouchDispatch(pending: PendingTouchDispatch): boolean {
  return (
    pending.wheelDeltaX !== 0 ||
    pending.wheelDeltaY !== 0 ||
    pending.moveNorm !== null ||
    pending.moveClient !== null
  );
}

export function coalesceTouchActions(
  pending: PendingTouchDispatch,
  actions: TouchGestureAction[],
): TouchGestureAction[] {
  const passthrough: TouchGestureAction[] = [];
  for (const act of actions) {
    if (act.kind === 'scroll') {
      pending.wheelDeltaX += act.deltaX;
      pending.wheelDeltaY += act.deltaY;
      pending.wheelClient = { clientX: act.clientX, clientY: act.clientY };
    } else if (act.kind === 'mouse_norm' && act.phase === 'move') {
      pending.moveNorm = { x: act.x, y: act.y };
    } else if (act.kind === 'mouse_client' && act.phase === 'move') {
      pending.moveClient = { clientX: act.clientX, clientY: act.clientY, button: act.button };
    } else {
      passthrough.push(act);
    }
  }
  return passthrough;
}

export function drainPendingTouchActions(
  pending: PendingTouchDispatch,
  fallbackClient: { clientX: number; clientY: number },
): TouchGestureAction[] {
  const actions: TouchGestureAction[] = [];
  if (pending.wheelDeltaX !== 0 || pending.wheelDeltaY !== 0) {
    const pt = pending.wheelClient ?? fallbackClient;
    actions.push({
      kind: 'scroll',
      clientX: pt.clientX,
      clientY: pt.clientY,
      deltaX: pending.wheelDeltaX,
      deltaY: pending.wheelDeltaY,
    });
  }
  pending.wheelDeltaX = 0;
  pending.wheelDeltaY = 0;
  pending.wheelClient = null;

  if (pending.moveNorm) {
    actions.push({
      kind: 'mouse_norm',
      x: pending.moveNorm.x,
      y: pending.moveNorm.y,
      phase: 'move',
      button: 'left',
    });
    pending.moveNorm = null;
  }

  if (pending.moveClient) {
    actions.push({
      kind: 'mouse_client',
      clientX: pending.moveClient.clientX,
      clientY: pending.moveClient.clientY,
      phase: 'move',
      button: pending.moveClient.button,
    });
    pending.moveClient = null;
  }
  return actions;
}

export function formatRunnerRemoteBadge(
  rttMs: number,
  hudFps: number,
  quality: RemoteQualityPreset,
  isEn: boolean,
): string {
  const base = isEn ? 'Public · Runner Tunnel' : '公网 · 复用 Runner';
  const qual = quality === 'hd' ? (isEn ? 'HD' : '高清') : (isEn ? 'Smooth' : '流畅');
  const rttPart = rttMs > 0 ? ` · ${rttMs}ms` : '';
  const fpsPart = rttMs > 0 || hudFps > 0 ? ` · ${Math.max(0, hudFps)}fps` : '';
  return `${base} · ${qual}${rttPart}${fpsPart}`;
}

export function shouldFallbackToFullScreenCapture(
  capturedWindow: number | null,
  result: { ok: boolean; errorCode?: string },
): boolean {
  return capturedWindow !== null && !result.ok && result.errorCode === 'window_not_found';
}

export function isLatestRequest(
  requestSeq: number,
  currentSeq: number,
  signal?: AbortSignal,
  mounted = true,
): boolean {
  return mounted && requestSeq === currentSeq && !signal?.aborted;
}

export function computeCaptureProfile(
  preset: RemoteQualityPreset,
  autoDownscaled: boolean,
  mobileControls: boolean,
): { maxWidth: number; jpegQuality: number } {
  return {
    maxWidth: autoDownscaled
      ? (preset === 'hd' ? 960 : 640)
      : (preset === 'hd' ? 1440 : (mobileControls ? 840 : 1024)),
    jpegQuality: autoDownscaled ? (preset === 'hd' ? 60 : 46) : (preset === 'hd' ? 74 : 58),
  };
}

export function updateAdaptiveRtt(
  emaRttMs: number,
  elapsedMs: number,
  autoDownscaled: boolean,
): { emaRttMs: number; autoDownscaled: boolean } {
  const sample = Math.min(elapsedMs, 5_000);
  const nextEma = emaRttMs === 0 ? sample : emaRttMs * 0.7 + sample * 0.3;
  const nextDownscaled = nextEma > 900 ? true : nextEma < 400 ? false : autoDownscaled;
  return { emaRttMs: nextEma, autoDownscaled: nextDownscaled };
}

export function computeCaptureErrorBackoffMs(consecutiveErrors: number, random = Math.random()): number {
  const backoff = Math.min(4_000, 500 * 2 ** Math.max(0, consecutiveErrors - 1));
  return Math.round(backoff * (0.5 + random * 0.5));
}

export function evaluateCaptureFailure(
  consecutiveErrors: number,
  didOpen: boolean,
  random = Math.random(),
): { nextErrors: number; exhausted: boolean; waitMs: number } {
  const nextErrors = consecutiveErrors + 1;
  const maxErrs = didOpen ? 6 : 2;
  const exhausted = nextErrors >= maxErrs;
  return {
    nextErrors,
    exhausted,
    waitMs: exhausted ? 0 : computeCaptureErrorBackoffMs(nextErrors, random),
  };
}

export function classifyInitialJpegFrame(
  frame: { unchanged?: boolean; jpegBase64?: string },
): { valid: boolean; jpegBase64: string } {
  const jpegBase64 = frame.jpegBase64?.trim() ?? '';
  if (frame.unchanged || !jpegBase64) {
    return { valid: false, jpegBase64: '' };
  }
  return { valid: true, jpegBase64 };
}

export function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const setTimer = typeof window !== 'undefined' && typeof window.setTimeout === 'function'
      ? window.setTimeout.bind(window)
      : setTimeout;
    const clearTimer = typeof window !== 'undefined' && typeof window.clearTimeout === 'function'
      ? window.clearTimeout.bind(window)
      : clearTimeout;
    const onAbort = () => {
      clearTimer(timer);
      resolve();
    };
    const timer = setTimer(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function decodeJpegBase64<T>(
  jpegBase64: string,
  onDecoded: (source: ImageBitmap | HTMLImageElement, width: number, height: number) => T,
): Promise<T> {
  const binary = atob(jpegBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    try {
      return onDecoded(bmp, bmp.width, bmp.height);
    } finally {
      bmp.close();
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise<T>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(onDecoded(img, img.naturalWidth, img.naturalHeight));
      img.onerror = () => reject(new Error('image_decode_failed'));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function verifyJpegBase64(jpegBase64: string): Promise<boolean> {
  return decodeJpegBase64(jpegBase64, (_source, width, height) => width > 0 && height > 0);
}

export interface InitialJpegFrameOutcome {
  ready: boolean;
  didDraw: boolean;
  decodeFailed: boolean;
  buffered: boolean;
  jpegBase64: string;
}

export async function prepareInitialJpegFrame(
  frame: { unchanged?: boolean; jpegBase64?: string; hash: string },
  canvas: HTMLCanvasElement | null,
  isCurrent: () => boolean,
  onCommittedHash: (hash: string) => void,
): Promise<InitialJpegFrameOutcome> {
  const initial = classifyInitialJpegFrame(frame);
  if (!initial.valid) {
    return { ready: false, didDraw: false, decodeFailed: true, buffered: false, jpegBase64: '' };
  }
  try {
    if (canvas) {
      const drawn = await drawJpegBase64ToCanvas(canvas, initial.jpegBase64, isCurrent);
      if (drawn && frame.hash) onCommittedHash(frame.hash);
      return { ready: drawn, didDraw: drawn, decodeFailed: false, buffered: false, jpegBase64: initial.jpegBase64 };
    }
    const decodable = await verifyJpegBase64(initial.jpegBase64);
    if (!isCurrent()) {
      return { ready: false, didDraw: false, decodeFailed: false, buffered: false, jpegBase64: '' };
    }
    return { ready: decodable, didDraw: false, decodeFailed: !decodable, buffered: decodable, jpegBase64: initial.jpegBase64 };
  } catch {
    return { ready: false, didDraw: false, decodeFailed: true, buffered: false, jpegBase64: '' };
  }
}

export async function drawJpegBase64ToCanvas(
  canvas: HTMLCanvasElement,
  jpegBase64: string,
  shouldCommit?: () => boolean,
): Promise<boolean> {
  return decodeJpegBase64(jpegBase64, (source, width, height) => {
    if (shouldCommit && !shouldCommit()) return false;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.parentElement?.style.setProperty('--rd-ratio', String(width / height));
    canvas.getContext('2d')?.drawImage(source, 0, 0, width, height);
    return true;
  });
}
