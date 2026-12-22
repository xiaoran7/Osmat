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

export function isBareModifierKey(key: string): boolean {
  return BARE_MODIFIER_KEYS.has(key);
}

export interface CanvasKeyEventLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

export function buildCanvasKeyInputPayload(event: CanvasKeyEventLike): RunnerDesktopInputPayload | null {
  if (!event.key || event.key === 'Unidentified' || event.isComposing || isBareModifierKey(event.key)) {
    return null;
  }
  const isPrintable = event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey;
  if (isPrintable) {
    return { kind: 'text', text: event.key };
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
  const dx = clientX - state.lastX;
  const dy = clientY - state.lastY;
  if (Math.hypot(clientX - state.startX, clientY - state.startY) > moveThresholdPx) {
    state.moved = true;
  }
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

export function formatRunnerRemoteBadge(
  rttMs: number,
  hudFps: number,
  quality: RemoteQualityPreset,
  isEn: boolean,
): string {
  const base = isEn ? 'Public · Runner Tunnel' : '公网 · 复用 Runner';
  const qual = quality === 'hd' ? (isEn ? 'HD' : '高清') : (isEn ? 'Smooth' : '流畅');
  const rttPart = rttMs > 0 ? ` · ${rttMs}ms` : '';
  const fpsPart = hudFps > 0 ? ` · ${hudFps}fps` : '';
  return `${base} · ${qual}${rttPart}${fpsPart}`;
}
