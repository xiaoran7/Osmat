/**
 * Interactive Runner-Tunneled Remote Desktop `<canvas>` + CJK IME Surface (`RemoteDesktopCanvasSurface.tsx`).
 * Maps mouse, wheel, keyboard, touch (`scroll` / `direct` / `trackpad`), and CJK IME text directly into
 * `POST /v3/remote/runners/:id/desktop` (`action: "input"`), triggering an immediate frame burst after input.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState, type RefObject, type TouchEvent as ReactTouchEvent } from 'react';
import type { RunnerDesktopInputPayload } from '../lib/remoteDesktopClient';
import {
  advanceTouchMove,
  buildCanvasKeyInputPayload,
  coalesceDesktopWheel,
  coalesceTouchActions,
  computeContainContentRect,
  createPendingTouchDispatch,
  createTouchGestureState,
  drainPendingTouchActions,
  finishTouchGesture,
  hasPendingTouchDispatch,
  isCanvasFocusReleaseShortcut,
  mapClientToContainNorm,
  mapDomButtonToRunner,
  normalizeWheelEventDeltas,
  shouldForwardDesktopWheelEvent,
  type PendingDesktopWheel,
  type PendingTouchDispatch,
  type RunnerMouseButton,
  type TouchGestureAction,
  type TouchGestureMode,
  type TouchGestureState,
  type VirtualMouseAction,
} from '../lib/remoteDesktopInput';

export interface RemoteDesktopSurfaceHandle {
  cancelPendingInputs: () => void;
  releaseAllInputs: () => void;
  sendMouse: (action: VirtualMouseAction) => void;
}

export interface RemoteDesktopCanvasSurfaceProps {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  surfaceControlRef: RefObject<RemoteDesktopSurfaceHandle | null>;
  gestureMode: TouchGestureMode;
  isEn: boolean;
  /** Input is batched on the video channel, so the pointer can track the display rate. */
  streaming?: boolean;
  onSendInput: (input: RunnerDesktopInputPayload) => void;
  onReleaseFocus?: () => void;
}

const TOUCH_THROTTLE_MS = 55;
const STREAM_MOVE_THROTTLE_MS = 16;
const DESKTOP_DRAG_MOVE_THROTTLE_MS = 45;
const DESKTOP_HOVER_MOVE_THROTTLE_MS = 110;

export function RemoteDesktopCanvasSurface({
  canvasRef,
  surfaceControlRef,
  gestureMode,
  isEn,
  streaming = false,
  onSendInput,
  onReleaseFocus,
}: RemoteDesktopCanvasSurfaceProps) {
  const focusHintId = useId();
  const touchGapMs = streaming ? STREAM_MOVE_THROTTLE_MS : TOUCH_THROTTLE_MS;
  const multiTouchRef = useRef(false);
  const pressedButtonsRef = useRef<Set<RunnerMouseButton>>(new Set());
  const activePointerIdRef = useRef<number | null>(null);
  const lastNormPtRef = useRef<{ x: number; y: number } | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const pendingDesktopMoveRef = useRef<{ x: number; y: number } | null>(null);
  const desktopMoveTimerRef = useRef<number | null>(null);
  const pendingTouchRef = useRef<PendingTouchDispatch>(createPendingTouchDispatch());
  const trailingFlushTimerRef = useRef<number | null>(null);
  const lastDesktopWheelSentAtRef = useRef(0);
  const pendingDesktopWheelRef = useRef<PendingDesktopWheel | null>(null);
  const desktopWheelTimerRef = useRef<number | null>(null);
  const trackpadNormRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const [trackpadDot, setTrackpadDot] = useState<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const touchStateRef = useRef<TouchGestureState>(createTouchGestureState());
  const gestureModeRef = useRef<TouchGestureMode>(gestureMode);
  gestureModeRef.current = gestureMode;

  const mapClientToNorm = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      return mapClientToContainNorm(
        clientX,
        clientY,
        canvas.getBoundingClientRect(),
        canvas.width,
        canvas.height,
      );
    },
    [canvasRef],
  );

  const getSurfaceSize = useCallback((): { width: number; height: number } => {
    const canvas = canvasRef.current;
    const rect = canvas
      ? computeContainContentRect(canvas.getBoundingClientRect(), canvas.width, canvas.height)
      : null;
    return {
      width: rect && rect.width > 0 ? rect.width : 360,
      height: rect && rect.height > 0 ? rect.height : 240,
    };
  }, [canvasRef]);

  const dispatchTouchActions = useCallback(
    (actions: TouchGestureAction[]) => {
      for (const act of actions) {
        if (act.kind === 'scroll') {
          const pt = mapClientToNorm(act.clientX, act.clientY);
          if (pt) {
            onSendInput({ kind: 'wheel', x: pt.x, y: pt.y, delta_x: act.deltaX, delta_y: act.deltaY });
          }
        } else if (act.kind === 'mouse_norm') {
          lastNormPtRef.current = { x: act.x, y: act.y };
          onSendInput({
            kind: act.phase === 'click' ? 'click' : 'move',
            x: act.x,
            y: act.y,
            button: act.button,
          });
        } else {
          const pt = mapClientToNorm(act.clientX, act.clientY) ?? (act.phase === 'up' ? lastNormPtRef.current : null);
          if (!pt) continue;
          lastNormPtRef.current = pt;
          if (act.phase === 'down') {
            onSendInput({ kind: 'mousedown', x: pt.x, y: pt.y, button: act.button });
          } else if (act.phase === 'up') {
            onSendInput({ kind: 'mouseup', x: pt.x, y: pt.y, button: act.button });
          } else if (act.phase === 'click') {
            onSendInput({ kind: 'click', x: pt.x, y: pt.y, button: act.button });
          } else {
            onSendInput({ kind: 'move', x: pt.x, y: pt.y });
          }
        }
      }
    },
    [mapClientToNorm, onSendInput],
  );

  const releaseActivePointerCapture = useCallback(
    (target?: HTMLCanvasElement | null) => {
      const pointerId = activePointerIdRef.current;
      activePointerIdRef.current = null;
      if (pointerId === null) return;
      const el = target ?? canvasRef.current;
      if (el?.hasPointerCapture?.(pointerId)) {
        el.releasePointerCapture?.(pointerId);
      }
    },
    [canvasRef],
  );

  const clearDesktopMoveTimer = useCallback(() => {
    if (desktopMoveTimerRef.current !== null) {
      window.clearTimeout(desktopMoveTimerRef.current);
      desktopMoveTimerRef.current = null;
    }
  }, []);

  const resetPendingDesktopMove = useCallback(() => {
    clearDesktopMoveTimer();
    pendingDesktopMoveRef.current = null;
  }, [clearDesktopMoveTimer]);

  const flushPendingDesktopMove = useCallback(() => {
    clearDesktopMoveTimer();
    const pending = pendingDesktopMoveRef.current;
    pendingDesktopMoveRef.current = null;
    if (!pending) return;
    lastMoveSentAtRef.current = performance.now();
    lastNormPtRef.current = pending;
    onSendInput({ kind: 'move', x: pending.x, y: pending.y });
  }, [clearDesktopMoveTimer, onSendInput]);

  const scheduleDesktopMoveFlush = useCallback(
    (delayMs: number) => {
      if (desktopMoveTimerRef.current !== null) return;
      desktopMoveTimerRef.current = window.setTimeout(() => {
        desktopMoveTimerRef.current = null;
        flushPendingDesktopMove();
      }, Math.max(1, Math.ceil(delayMs)));
    },
    [flushPendingDesktopMove],
  );

  const clearTrailingTouchTimer = useCallback(() => {
    if (trailingFlushTimerRef.current !== null) {
      window.clearTimeout(trailingFlushTimerRef.current);
      trailingFlushTimerRef.current = null;
    }
  }, []);

  const clearDesktopWheelTimer = useCallback(() => {
    if (desktopWheelTimerRef.current !== null) {
      window.clearTimeout(desktopWheelTimerRef.current);
      desktopWheelTimerRef.current = null;
    }
  }, []);

  const resetPendingDesktopWheel = useCallback(() => {
    clearDesktopWheelTimer();
    pendingDesktopWheelRef.current = null;
  }, [clearDesktopWheelTimer]);

  const flushPendingDesktopWheel = useCallback(() => {
    clearDesktopWheelTimer();
    const pending = pendingDesktopWheelRef.current;
    pendingDesktopWheelRef.current = null;
    if (!pending || (pending.deltaX === 0 && pending.deltaY === 0)) return;
    lastDesktopWheelSentAtRef.current = performance.now();
    onSendInput({
      kind: 'wheel',
      x: pending.x,
      y: pending.y,
      delta_x: pending.deltaX,
      delta_y: pending.deltaY,
    });
  }, [clearDesktopWheelTimer, onSendInput]);

  const scheduleDesktopWheelFlush = useCallback(
    (delayMs: number) => {
      if (desktopWheelTimerRef.current !== null) return;
      desktopWheelTimerRef.current = window.setTimeout(() => {
        desktopWheelTimerRef.current = null;
        flushPendingDesktopWheel();
      }, Math.max(1, Math.ceil(delayMs)));
    },
    [flushPendingDesktopWheel],
  );

  const resetPendingTouchState = useCallback(() => {
    clearTrailingTouchTimer();
    pendingTouchRef.current = createPendingTouchDispatch();
  }, [clearTrailingTouchTimer]);

  const flushPendingTouchActions = useCallback(() => {
    clearTrailingTouchTimer();
    const actions = drainPendingTouchActions(pendingTouchRef.current, {
      clientX: touchStateRef.current.startX,
      clientY: touchStateRef.current.startY,
    });
    if (actions.length > 0) {
      lastMoveSentAtRef.current = performance.now();
      dispatchTouchActions(actions);
    }
  }, [clearTrailingTouchTimer, dispatchTouchActions]);

  const scheduleTrailingTouchFlush = useCallback(
    (delayMs: number) => {
      if (trailingFlushTimerRef.current !== null) return;
      trailingFlushTimerRef.current = window.setTimeout(() => {
        trailingFlushTimerRef.current = null;
        flushPendingTouchActions();
      }, Math.max(1, Math.ceil(delayMs)));
    },
    [flushPendingTouchActions],
  );

  const flushDirectTouchDrag = useCallback(() => {
    if (!touchStateRef.current.directPressed) return;
    const actions = finishTouchGesture(
      touchStateRef.current,
      touchStateRef.current.lastX,
      touchStateRef.current.lastY,
      gestureModeRef.current,
      trackpadNormRef.current,
      true,
    );
    dispatchTouchActions(actions);
  }, [dispatchTouchActions]);

  const cancelPendingInputs = useCallback(() => {
    resetPendingDesktopMove();
    resetPendingDesktopWheel();
    resetPendingTouchState();
  }, [resetPendingDesktopMove, resetPendingDesktopWheel, resetPendingTouchState]);

  const releaseAllInputs = useCallback(() => {
    cancelPendingInputs();
    releaseActivePointerCapture();
    const pressed = Array.from(pressedButtonsRef.current);
    pressedButtonsRef.current.clear();
    const pt = lastNormPtRef.current;
    if (pt) {
      for (const button of pressed) {
        onSendInput({
          kind: 'mouseup',
          x: pt.x,
          y: pt.y,
          button,
        });
      }
    }
    flushDirectTouchDrag();
  }, [cancelPendingInputs, flushDirectTouchDrag, onSendInput, releaseActivePointerCapture]);

  const releaseAllInputsRef = useRef(releaseAllInputs);
  releaseAllInputsRef.current = releaseAllInputs;

  useEffect(() => {
    return () => {
      releaseAllInputsRef.current();
    };
  }, []);

  useEffect(() => {
    flushPendingTouchActions();
    flushDirectTouchDrag();
    touchStateRef.current = createTouchGestureState();
  }, [flushDirectTouchDrag, flushPendingTouchActions, gestureMode]);

  useEffect(() => {
    const onMouseUp = (e?: MouseEvent) => {
      if (pressedButtonsRef.current.size === 0) return;
      let buttonsToRelease: RunnerMouseButton[];
      if (e && typeof e.button === 'number') {
        const btn = mapDomButtonToRunner(e.button);
        if (!pressedButtonsRef.current.has(btn)) return;
        pressedButtonsRef.current.delete(btn);
        buttonsToRelease = [btn];
      } else {
        buttonsToRelease = Array.from(pressedButtonsRef.current);
        pressedButtonsRef.current.clear();
      }
      resetPendingDesktopMove();
      if (pressedButtonsRef.current.size === 0) {
        releaseActivePointerCapture();
      }
      const mapped =
        e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
          ? mapClientToNorm(e.clientX, e.clientY)
          : null;
      const pt = mapped ?? lastNormPtRef.current;
      if (pt) {
        lastNormPtRef.current = pt;
        for (const button of buttonsToRelease) {
          onSendInput({
            kind: 'mouseup',
            x: pt.x,
            y: pt.y,
            button,
          });
        }
      }
    };
    const onBlur = () => releaseAllInputs();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) releaseAllInputs();
    };
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearDesktopMoveTimer();
      clearDesktopWheelTimer();
      clearTrailingTouchTimer();
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [
    clearDesktopMoveTimer,
    clearDesktopWheelTimer,
    clearTrailingTouchTimer,
    mapClientToNorm,
    onSendInput,
    releaseActivePointerCapture,
    releaseAllInputs,
    resetPendingDesktopMove,
  ]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!shouldForwardDesktopWheelEvent(e)) return;
      const pt = mapClientToNorm(e.clientX, e.clientY);
      if (!pt) return;
      const { deltaX, deltaY } = normalizeWheelEventDeltas(e);
      if (deltaX === 0 && deltaY === 0) return;
      pendingDesktopWheelRef.current = coalesceDesktopWheel(
        pendingDesktopWheelRef.current,
        pt.x,
        pt.y,
        deltaX,
        deltaY,
      );
      const elapsed = performance.now() - lastDesktopWheelSentAtRef.current;
      if (elapsed >= touchGapMs) {
        flushPendingDesktopWheel();
      } else {
        scheduleDesktopWheelFlush(touchGapMs - elapsed);
      }
    };
    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', handleWheel);
    };
  }, [canvasRef, flushPendingDesktopWheel, mapClientToNorm, scheduleDesktopWheelFlush, touchGapMs]);

  useImperativeHandle(
    surfaceControlRef,
    () => ({
      cancelPendingInputs,
      releaseAllInputs,
      sendMouse: (action) => {
        const point = trackpadNormRef.current;
        if (action === 'up' || action === 'down') {
          onSendInput({ kind: 'wheel', ...point, delta_x: 0, delta_y: action === 'up' ? 120 : -120 });
        } else {
          onSendInput({ kind: action === 'double' ? 'dblclick' : 'click', ...point, button: action === 'right' ? 'right' : 'left' });
        }
      },
    }),
    [cancelPendingInputs, onSendInput, releaseAllInputs],
  );

  const handleTouchStart = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    multiTouchRef.current = e.touches.length > 1;
    if (e.touches.length !== 1) {
      flushPendingTouchActions();
      flushDirectTouchDrag();
      return;
    }
    const t0 = e.touches[0]!;
    touchStateRef.current = createTouchGestureState(t0.clientX, t0.clientY);
  };

  const handleTouchMove = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (multiTouchRef.current || e.touches.length !== 1) {
      flushPendingTouchActions();
      flushDirectTouchDrag();
      return;
    }
    const t0 = e.touches[0]!;
    const { actions, nextTrackpadNorm } = advanceTouchMove(
      touchStateRef.current,
      t0.clientX,
      t0.clientY,
      gestureMode,
      trackpadNormRef.current,
      getSurfaceSize(),
    );
    if (gestureMode === 'trackpad') {
      trackpadNormRef.current = nextTrackpadNorm;
      setTrackpadDot(nextTrackpadNorm);
    }
    const immediateActions = coalesceTouchActions(pendingTouchRef.current, actions);
    const now = performance.now();
    const elapsed = now - lastMoveSentAtRef.current;

    if (immediateActions.length > 0) {
      dispatchTouchActions(immediateActions);
    }
    if (hasPendingTouchDispatch(pendingTouchRef.current)) {
      if (elapsed >= touchGapMs) {
        flushPendingTouchActions();
      } else {
        scheduleTrailingTouchFlush(touchGapMs - elapsed);
      }
    }
  };

  const handleTouchEnd = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    const wasMultiTouch = multiTouchRef.current;
    if (e.touches.length === 0) {
      multiTouchRef.current = false;
    }
    if (wasMultiTouch) {
      clearTrailingTouchTimer();
      return;
    }
    flushPendingTouchActions();
    const t0 = e.changedTouches[0];
    if (!t0) return;
    const actions = finishTouchGesture(
      touchStateRef.current,
      t0.clientX,
      t0.clientY,
      gestureMode,
      trackpadNormRef.current,
      false,
    );
    dispatchTouchActions(actions);
  };

  const handleTouchCancel = (e: ReactTouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 0) {
      multiTouchRef.current = false;
    }
    flushPendingTouchActions();
    const t0 = e.changedTouches[0];
    const actions = finishTouchGesture(
      touchStateRef.current,
      t0?.clientX ?? touchStateRef.current.lastX,
      t0?.clientY ?? touchStateRef.current.lastY,
      gestureMode,
      trackpadNormRef.current,
      true,
    );
    dispatchTouchActions(actions);
  };

  return (
    <div className="rd-surface">
      <canvas
        ref={canvasRef}
        className="rd-canvas"
        aria-label={isEn ? 'Remote desktop' : '远程桌面'}
        aria-describedby={focusHintId}
        tabIndex={0}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (e.pointerType === 'touch') return;
          canvasRef.current?.focus();
          const pt = mapClientToNorm(e.clientX, e.clientY);
          if (!pt) return;
          flushPendingDesktopWheel();
          resetPendingDesktopMove();
          if (typeof e.pointerId === 'number') {
            if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
              releaseActivePointerCapture(e.currentTarget);
            }
            activePointerIdRef.current = e.pointerId;
            e.currentTarget?.setPointerCapture?.(e.pointerId);
          }
          const btn = mapDomButtonToRunner(e.button);
          lastNormPtRef.current = pt;
          if (pressedButtonsRef.current.has(btn)) return;
          pressedButtonsRef.current.add(btn);
          onSendInput({ kind: 'mousedown', x: pt.x, y: pt.y, button: btn });
        }}
        onPointerMove={(e) => {
          if (e.pointerType === 'touch') return;
          const pt = mapClientToNorm(e.clientX, e.clientY);
          if (!pt) return;
          const now = performance.now();
          const minGap = streaming
            ? STREAM_MOVE_THROTTLE_MS
            : pressedButtonsRef.current.size > 0
              ? DESKTOP_DRAG_MOVE_THROTTLE_MS
              : DESKTOP_HOVER_MOVE_THROTTLE_MS;
          const elapsed = now - lastMoveSentAtRef.current;
          if (elapsed < minGap) {
            pendingDesktopMoveRef.current = pt;
            scheduleDesktopMoveFlush(minGap - elapsed);
            return;
          }
          clearDesktopMoveTimer();
          pendingDesktopMoveRef.current = null;
          lastMoveSentAtRef.current = now;
          lastNormPtRef.current = pt;
          onSendInput({ kind: 'move', x: pt.x, y: pt.y });
        }}
        onPointerUp={(e) => {
          if (e.pointerType === 'touch') return;
          flushPendingDesktopWheel();
          const btn = mapDomButtonToRunner(e.button);
          if (!pressedButtonsRef.current.has(btn)) {
            if (pressedButtonsRef.current.size === 0) {
              releaseActivePointerCapture(e.currentTarget);
            }
            return;
          }
          const fallbackPt = pendingDesktopMoveRef.current ?? lastNormPtRef.current;
          resetPendingDesktopMove();
          pressedButtonsRef.current.delete(btn);
          if (pressedButtonsRef.current.size === 0) {
            releaseActivePointerCapture(e.currentTarget);
          }
          const pt = mapClientToNorm(e.clientX, e.clientY) ?? fallbackPt;
          if (!pt) return;
          lastNormPtRef.current = pt;
          onSendInput({ kind: 'mouseup', x: pt.x, y: pt.y, button: btn });
        }}
        onPointerCancel={releaseAllInputs}
        onLostPointerCapture={(e) => {
          if (e.pointerType === 'touch') return;
          if (activePointerIdRef.current !== e.pointerId) return;
          if (pressedButtonsRef.current.size > 0) {
            releaseAllInputs();
            return;
          }
          activePointerIdRef.current = null;
        }}
        onKeyDown={(e) => {
          const keyEvent = {
            key: e.key,
            code: e.code,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            metaKey: e.metaKey,
            isComposing: e.nativeEvent.isComposing,
            keyCode: e.nativeEvent.keyCode,
          };
          if (isCanvasFocusReleaseShortcut(keyEvent)) {
            e.preventDefault();
            e.stopPropagation();
            releaseAllInputs();
            if (onReleaseFocus) {
              onReleaseFocus();
            } else {
              canvasRef.current?.blur();
            }
            return;
          }
          const payload = buildCanvasKeyInputPayload(keyEvent);
          if (!payload) return;
          e.preventDefault();
          e.stopPropagation();
          flushPendingDesktopWheel();
          onSendInput(payload);
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      />
      <span id={focusHintId} className="rd-focus-hint">
        {isEn ? 'Press Ctrl+Alt+Esc to leave remote desktop' : '按 Ctrl+Alt+Esc 退出远程桌面焦点'}
      </span>
      {gestureMode === 'trackpad' ? (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: `${trackpadDot.x * 100}%`,
            top: `${trackpadDot.y * 100}%`,
            width: 14,
            height: 14,
            marginLeft: -7,
            marginTop: -7,
            borderRadius: '999px',
            border: '2px solid #ffffff',
            background: 'rgba(224, 139, 82, 0.85)',
            boxShadow: '0 2px 6px rgba(0,0,0,0.45)',
            pointerEvents: 'none',
          }}
        />
      ) : null}
    </div>
  );
}
