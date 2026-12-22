/**
 * Interactive Runner-Tunneled Remote Desktop `<canvas>` + CJK IME Surface (`RemoteDesktopCanvasSurface.tsx`).
 * Maps mouse, wheel, keyboard, touch (`scroll` / `direct` / `trackpad`), and CJK IME text directly into
 * `POST /v3/remote/runners/:id/desktop` (`action: "input"`), triggering an immediate frame burst after input.
 * Author: Tanner
 */
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react';
import type { RunnerDesktopInputPayload } from '../lib/remoteDesktopClient';
import {
  advanceTouchMove,
  buildCanvasKeyInputPayload,
  createTouchGestureState,
  finishTouchGesture,
  mapDomButtonToRunner,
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
}

export function RemoteDesktopCanvasSurface({
  canvasRef,
  surfaceControlRef,
  gestureMode,
  isEn,
  onSendInput,
}: RemoteDesktopCanvasSurfaceProps) {
  const multiTouchRef = useRef(false);
  const draggingRef = useRef(false);
  const dragButtonRef = useRef<RunnerMouseButton>('left');
  const lastNormPtRef = useRef<{ x: number; y: number } | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const trackpadNormRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const [trackpadDot, setTrackpadDot] = useState<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const touchStateRef = useRef<TouchGestureState>(createTouchGestureState());
  const gestureModeRef = useRef<TouchGestureMode>(gestureMode);
  gestureModeRef.current = gestureMode;

  const mapClientToNorm = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      return { x, y };
    },
    [canvasRef],
  );

  const getSurfaceSize = useCallback((): { width: number; height: number } => {
    const rect = canvasRef.current?.getBoundingClientRect();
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
  }, [flushDirectTouchDrag, onSendInput]);

  const releaseAllInputsRef = useRef(releaseAllInputs);
  releaseAllInputsRef.current = releaseAllInputs;

  useEffect(() => {
    return () => {
      releaseAllInputsRef.current();
    };
  }, []);

  useEffect(() => {
    flushDirectTouchDrag();
    touchStateRef.current = createTouchGestureState();
  }, [flushDirectTouchDrag, gestureMode]);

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
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [onSendInput, releaseAllInputs]);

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

  return (
    <div className="rd-surface">
      <canvas
        ref={canvasRef}
        className="rd-canvas"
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
          const payload = buildCanvasKeyInputPayload({
            key: e.key,
            code: e.code,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            metaKey: e.metaKey,
            isComposing: e.nativeEvent.isComposing,
          });
          if (!payload) return;
          e.preventDefault();
          onSendInput(payload);
        }}
        onTouchStart={(e) => {
          multiTouchRef.current = e.touches.length > 1;
          if (e.touches.length !== 1) {
            flushDirectTouchDrag();
            return;
          }
          const t0 = e.touches[0]!;
          touchStateRef.current = createTouchGestureState(t0.clientX, t0.clientY);
        }}
        onTouchMove={(e) => {
          if (multiTouchRef.current || e.touches.length !== 1) {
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
          const now = performance.now();
          if (now - lastMoveSentAtRef.current < 55 && actions.length < 2) return;
          lastMoveSentAtRef.current = now;
          dispatchTouchActions(actions);
        }}
        onTouchEnd={(e) => {
          if (multiTouchRef.current) return;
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
        }}
        onTouchCancel={(e) => {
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
        }}
      />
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
