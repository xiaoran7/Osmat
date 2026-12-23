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
  coalesceTouchActions,
  computeContainContentRect,
  createTouchGestureState,
  drainPendingTouchActions,
  finishTouchGesture,
  isCanvasFocusReleaseShortcut,
  mapClientToContainNorm,
  mapDomButtonToRunner,
  type PendingTouchDispatch,
  type RunnerMouseButton,
  type TouchGestureAction,
  type TouchGestureMode,
  type TouchGestureState,
  type VirtualMouseAction,
} from '../lib/remoteDesktopInput';

export interface RemoteDesktopSurfaceHandle {
  releaseAllInputs: () => void;
  sendMouse: (action: VirtualMouseAction) => void;
}

export interface RemoteDesktopCanvasSurfaceProps {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  surfaceControlRef: RefObject<RemoteDesktopSurfaceHandle | null>;
  gestureMode: TouchGestureMode;
  isEn: boolean;
  onSendInput: (input: RunnerDesktopInputPayload) => void;
  onReleaseFocus?: () => void;
}

const TOUCH_THROTTLE_MS = 55;

export function RemoteDesktopCanvasSurface({
  canvasRef,
  surfaceControlRef,
  gestureMode,
  isEn,
  onSendInput,
  onReleaseFocus,
}: RemoteDesktopCanvasSurfaceProps) {
  const focusHintId = useId();
  const multiTouchRef = useRef(false);
  const draggingRef = useRef(false);
  const dragButtonRef = useRef<RunnerMouseButton>('left');
  const lastNormPtRef = useRef<{ x: number; y: number } | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const pendingWheelDeltaXRef = useRef(0);
  const pendingWheelDeltaYRef = useRef(0);
  const pendingWheelClientRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const pendingMoveNormRef = useRef<{ x: number; y: number } | null>(null);
  const trailingFlushTimerRef = useRef<number | null>(null);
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

  const clearTrailingTouchTimer = useCallback(() => {
    if (trailingFlushTimerRef.current !== null) {
      window.clearTimeout(trailingFlushTimerRef.current);
      trailingFlushTimerRef.current = null;
    }
  }, []);

  const resetPendingTouchState = useCallback(() => {
    clearTrailingTouchTimer();
    pendingWheelDeltaXRef.current = 0;
    pendingWheelDeltaYRef.current = 0;
    pendingWheelClientRef.current = null;
    pendingMoveNormRef.current = null;
  }, [clearTrailingTouchTimer]);

  const flushPendingTouchActions = useCallback(() => {
    clearTrailingTouchTimer();
    const pending: PendingTouchDispatch = {
      wheelDeltaX: pendingWheelDeltaXRef.current,
      wheelDeltaY: pendingWheelDeltaYRef.current,
      wheelClient: pendingWheelClientRef.current,
      moveNorm: pendingMoveNormRef.current,
    };
    const actions = drainPendingTouchActions(pending, {
      clientX: touchStateRef.current.startX,
      clientY: touchStateRef.current.startY,
    });
    pendingWheelDeltaXRef.current = 0;
    pendingWheelDeltaYRef.current = 0;
    pendingWheelClientRef.current = null;
    pendingMoveNormRef.current = null;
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

  const releaseAllInputs = useCallback(() => {
    resetPendingTouchState();
    if (draggingRef.current) {
      draggingRef.current = false;
      if (lastNormPtRef.current) {
        onSendInput({
          kind: 'mouseup',
          x: lastNormPtRef.current.x,
          y: lastNormPtRef.current.y,
          button: dragButtonRef.current,
        });
      }
    }
    flushDirectTouchDrag();
  }, [flushDirectTouchDrag, onSendInput, resetPendingTouchState]);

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
    const onMouseUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      if (lastNormPtRef.current) {
        onSendInput({
          kind: 'mouseup',
          x: lastNormPtRef.current.x,
          y: lastNormPtRef.current.y,
          button: dragButtonRef.current,
        });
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
      clearTrailingTouchTimer();
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearTrailingTouchTimer, onSendInput, releaseAllInputs]);

  useImperativeHandle(
    surfaceControlRef,
    () => ({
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
    [onSendInput, releaseAllInputs],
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
    const pending: PendingTouchDispatch = {
      wheelDeltaX: pendingWheelDeltaXRef.current,
      wheelDeltaY: pendingWheelDeltaYRef.current,
      wheelClient: pendingWheelClientRef.current,
      moveNorm: pendingMoveNormRef.current,
    };
    const immediateActions = coalesceTouchActions(pending, actions);
    pendingWheelDeltaXRef.current = pending.wheelDeltaX;
    pendingWheelDeltaYRef.current = pending.wheelDeltaY;
    pendingWheelClientRef.current = pending.wheelClient;
    pendingMoveNormRef.current = pending.moveNorm;

    const now = performance.now();
    const elapsed = now - lastMoveSentAtRef.current;
    const hasPending =
      pendingWheelDeltaXRef.current !== 0 ||
      pendingWheelDeltaYRef.current !== 0 ||
      pendingMoveNormRef.current !== null;

    if (hasPending) {
      if (elapsed >= TOUCH_THROTTLE_MS) {
        flushPendingTouchActions();
      } else {
        scheduleTrailingTouchFlush(TOUCH_THROTTLE_MS - elapsed);
      }
    }
    if (immediateActions.length > 0) {
      if (elapsed < TOUCH_THROTTLE_MS && immediateActions.length < 2) return;
      lastMoveSentAtRef.current = now;
      dispatchTouchActions(immediateActions);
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
          const btn = mapDomButtonToRunner(e.button);
          lastNormPtRef.current = pt;
          draggingRef.current = true;
          dragButtonRef.current = btn;
          onSendInput({ kind: 'mousedown', x: pt.x, y: pt.y, button: btn });
        }}
        onPointerMove={(e) => {
          if (e.pointerType === 'touch') return;
          const now = performance.now();
          const minGap = draggingRef.current ? 45 : 110;
          if (now - lastMoveSentAtRef.current < minGap) return;
          const pt = mapClientToNorm(e.clientX, e.clientY);
          if (!pt) return;
          lastMoveSentAtRef.current = now;
          lastNormPtRef.current = pt;
          onSendInput({ kind: 'move', x: pt.x, y: pt.y });
        }}
        onPointerUp={(e) => {
          if (e.pointerType === 'touch' || !draggingRef.current) return;
          const pt = mapClientToNorm(e.clientX, e.clientY);
          const btn = mapDomButtonToRunner(e.button);
          draggingRef.current = false;
          if (!pt) return;
          lastNormPtRef.current = pt;
          onSendInput({ kind: 'mouseup', x: pt.x, y: pt.y, button: btn });
        }}
        onPointerCancel={releaseAllInputs}
        onWheel={(e) => {
          const pt = mapClientToNorm(e.clientX, e.clientY);
          if (!pt) return;
          onSendInput({
            kind: 'wheel',
            x: pt.x,
            y: pt.y,
            delta_x: -Math.round(e.deltaX),
            delta_y: -Math.round(e.deltaY),
          });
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
