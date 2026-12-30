/**
 * Zero-Config Runner-Tunneled Embedded Remote Control Stage (`RemoteDesktopStage.tsx`).
 * Reuses the user's already-authenticated `osmat-runner` public Gateway connection (`POST /v3/remote/runners/:id/desktop`).
 * - Auto-connects immediately on mount (zero Tailnet config, zero device codes, zero PINs).
 * - Adaptive JPEG delta streaming (`lastHash` skips unchanged frames) with automatic post-input burst refresh.
 * - Full-screen & single-window selection, mouse/wheel/keyboard/CJK-IME input, clipboard push, and mobile dock.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import '../styles/device-remote.css';
import {
  captureRunnerDesktopFrame,
  fetchRunnerDesktopScreenInfo,
  fetchRunnerDesktopWindows,
  focusRunnerDesktopWindow,
  sendRunnerDesktopInput,
  syncRunnerDesktopClipboard,
  describeDesktopError,
  type RunnerDesktopInputPayload,
  type RunnerDesktopWindow,
} from '../lib/remoteDesktopClient';
import {
  coalesceStageWheelInput,
  computeCaptureLoopDelay,
  drawJpegBase64ToCanvas,
  formatRunnerRemoteBadge,
  isLatestRequest,
  pruneAndComputeHudFps,
  shouldFallbackToFullScreenCapture,
  type PendingStageWheel,
  type RemoteQualityPreset,
  type TouchGestureMode,
} from '../lib/remoteDesktopInput';
import { formatDeviceTargetLabel } from '../lib/agenthubRunnerLabels';
import { DesktopStream, guardDesktopStreamCallbacks, untilVisible } from '../lib/remoteDesktopStream';
import type { ActiveDeviceDetailTarget } from '../state/useRemoteDesktopStore';
import { registerOverlayBackHandler } from './Primitives';
import { useRemoteLandscape, useRemoteMobileControls } from './useRemoteLandscape';
import { RemoteDesktopCanvasSurface, type RemoteDesktopSurfaceHandle } from './RemoteDesktopCanvasSurface';
import { RemoteDesktopMobileDock, RemoteDesktopStageBanners, RemoteDesktopStatusCard, RemoteDesktopTopbar, RemoteDesktopWindowsDrawer } from './RemoteDesktopStageChrome';

export interface RemoteDesktopStageProps {
  target: ActiveDeviceDetailTarget;
  isMobile: boolean;
  isEn: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export { drawJpegBase64ToCanvas };

const streamMaxWidth = (quality: RemoteQualityPreset): number => (quality === 'hd' ? 1920 : 1280);

export function RemoteDesktopStage({ target, isMobile, isEn, onClose, onToast }: RemoteDesktopStageProps) {
  const runnerId = target.runnerId?.trim() ?? '';
  const mobileControls = useRemoteMobileControls(isMobile);
  const mobileControlsRef = useRef(mobileControls);
  mobileControlsRef.current = mobileControls;
  const [panel, setPanel] = useState<'keys' | 'mouse' | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [errorText, setErrorText] = useState('');
  const [inputError, setInputError] = useState('');
  const inputQueue = useRef(Promise.resolve(true));
  const inputEpochRef = useRef(0);
  const inputAbortRef = useRef<AbortController | null>(null);
  const latestMove = useRef<RunnerDesktopInputPayload | null>(null);
  const pendingWheelRef = useRef<PendingStageWheel | null>(null);
  const [windows, setWindows] = useState<RunnerDesktopWindow[]>([]);
  const [activeHwnd, setActiveHwnd] = useState<number | null>(null);
  const [windowsDrawerOpen, setWindowsDrawerOpen] = useState(false);
  const [quality, setQuality] = useState<RemoteQualityPreset>(mobileControls ? 'smooth' : 'hd');
  const [gestureMode, setGestureMode] = useState<TouchGestureMode>('direct');
  const [rttMs, setRttMs] = useState(0);
  const [hudFps, setHudFps] = useState(0);
  const [sessionNonce, setSessionNonce] = useState(0);
  const [reconnecting, setReconnecting] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const streamRef = useRef<DesktopStream | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const surfaceControlRef = useRef<RemoteDesktopSurfaceHandle | null>(null);
  const activeHwndRef = useRef<number | null>(null);
  const qualityRef = useRef<RemoteQualityPreset>(quality);
  const lastHashRef = useRef<string>('');
  const pendingFirstFrameRef = useRef<{ jpegBase64: string; hash: string; epoch: number; seq: number } | null>(null);
  const frameEpochRef = useRef(0);
  const drawSeqRef = useRef(0);
  const captureAbortRef = useRef<AbortController | null>(null);
  const windowSwitchSeqRef = useRef(0);
  const windowSwitchAbortRef = useRef<AbortController | null>(null);
  const windowsRefreshSeqRef = useRef(0);
  const windowsRefreshAbortRef = useRef<AbortController | null>(null);
  const clipboardSyncSeqRef = useRef(0);
  const clipboardSyncAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const onToastRef = useRef(onToast);
  const idleStreakRef = useRef(0);
  const inputAckSeqRef = useRef(0);
  const frameTimestampsRef = useRef<number[]>([]);
  const wakeTimerRef = useRef<number | null>(null);
  const wakeResolverRef = useRef<(() => void) | null>(null);

  activeHwndRef.current = activeHwnd;
  qualityRef.current = quality;
  onToastRef.current = onToast;

  const { landscape, toggleLandscape } = useRemoteLandscape(mobileControls, overlayRef, isEn, onToast);

  useEffect(() => {
    if (!mobileControls) setPanel(null);
  }, [mobileControls]);

  const wakeCaptureLoop = useCallback(() => {
    if (wakeTimerRef.current !== null) {
      window.clearTimeout(wakeTimerRef.current);
      wakeTimerRef.current = null;
    }
    const resolve = wakeResolverRef.current;
    wakeResolverRef.current = null;
    resolve?.();
  }, []);

  const cancelPendingInputs = useCallback(() => {
    inputEpochRef.current += 1;
    latestMove.current = null;
    pendingWheelRef.current = null;
    surfaceControlRef.current?.cancelPendingInputs();
    streamRef.current?.cancelInputs();
    inputAbortRef.current?.abort();
    inputAbortRef.current = null;
  }, []);

  const releaseInputsBeforeTransition = useCallback(() => {
    surfaceControlRef.current?.releaseAllInputs();
    cancelPendingInputs();
  }, [cancelPendingInputs]);

  const cancelPendingWindowSwitch = useCallback(() => {
    windowSwitchSeqRef.current += 1;
    windowSwitchAbortRef.current?.abort();
    windowSwitchAbortRef.current = null;
  }, []);

  const syncHudFps = useCallback((now: number, didDraw: boolean) => {
    const next = pruneAndComputeHudFps(frameTimestampsRef.current, now, didDraw);
    frameTimestampsRef.current = next.timestamps;
    setHudFps(next.fps);
  }, []);

  const releaseCanvasBacking = useCallback(() => {
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }, []);

  const interruptCapture = useCallback(() => {
    frameEpochRef.current += 1;
    pendingFirstFrameRef.current = null;
    lastHashRef.current = '';
    idleStreakRef.current = 0;
    captureAbortRef.current?.abort();
    captureAbortRef.current = null;
    wakeCaptureLoop();
  }, [wakeCaptureLoop]);

  useEffect(() => {
    mountedRef.current = true;
    const onBlur = () => cancelPendingInputs();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        cancelPendingInputs();
      }
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mountedRef.current = false;
      cancelPendingWindowSwitch();
      windowsRefreshSeqRef.current += 1;
      windowsRefreshAbortRef.current?.abort();
      windowsRefreshAbortRef.current = null;
      clipboardSyncSeqRef.current += 1;
      clipboardSyncAbortRef.current?.abort();
      clipboardSyncAbortRef.current = null;
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cancelPendingInputs, cancelPendingWindowSwitch]);

  const refreshWindows = useCallback(async () => {
    if (!runnerId) return;
    const seq = ++windowsRefreshSeqRef.current;
    windowsRefreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    windowsRefreshAbortRef.current = ctrl;
    try {
      const res = await fetchRunnerDesktopWindows(runnerId, ctrl.signal, isEn);
      if (!isLatestRequest(seq, windowsRefreshSeqRef.current, ctrl.signal, mountedRef.current)) return;
      if (res.ok && res.data) {
        setWindows(res.data);
      }
    } finally {
      if (windowsRefreshAbortRef.current === ctrl) {
        windowsRefreshAbortRef.current = null;
      }
    }
  }, [isEn, runnerId]);

  // Release canvas backing memory whenever the stage disconnects or unmounts.
  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [connected]);

  // Draw buffered first frame as soon as `<canvas>` mounts, guarded by epoch & sequence.
  useEffect(() => {
    if (!connected || !pendingFirstFrameRef.current || !canvasRef.current) return;
    const pending = pendingFirstFrameRef.current;
    pendingFirstFrameRef.current = null;
    if (pending.epoch !== frameEpochRef.current || pending.seq !== drawSeqRef.current) return;
    const isCurrent = () => pending.epoch === frameEpochRef.current && pending.seq === drawSeqRef.current;
    void drawJpegBase64ToCanvas(canvasRef.current, pending.jpegBase64, isCurrent)
      .then((drawn) => {
        if (!drawn || !isCurrent()) return;
        if (pending.hash) lastHashRef.current = pending.hash;
        syncHudFps(performance.now(), true);
      })
      .catch(() => {
        if (!isCurrent()) return;
        lastHashRef.current = '';
        idleStreakRef.current = 0;
        wakeCaptureLoop();
      });
  }, [connected, syncHudFps, wakeCaptureLoop]);

  useEffect(() => {
    return registerOverlayBackHandler(() => {
      if (windowsDrawerOpen) {
        setWindowsDrawerOpen(false);
        return;
      }
      if (panel) {
        setPanel(null);
        return;
      }
      cancelPendingInputs();
      surfaceControlRef.current?.releaseAllInputs();
      releaseCanvasBacking();
      onClose();
    });
  }, [cancelPendingInputs, onClose, panel, releaseCanvasBacking, windowsDrawerOpen]);

  // Zero-config auto-connect + adaptive capture loop over authenticated Runner WS tunnel.
  useEffect(() => {
    const resetSessionState = () => {
      activeHwndRef.current = null;
      setActiveHwnd(null);
      setWindows([]);
      setStreaming(false);
      setReconnecting(false);
      setRttMs(0);
    };
    resetSessionState();

    if (!runnerId) {
      setConnecting(false);
      setConnected(false);
      setErrorText(isEn ? 'This workstation is not bound to osmat-runner yet.' : '该工作站尚未绑定 osmat-runner，无法建立远程操控。');
      return;
    }

    const ctrl = new AbortController();
    let cancelled = false;
    frameEpochRef.current += 1;
    pendingFirstFrameRef.current = null;
    lastHashRef.current = '';
    idleStreakRef.current = 0;
    frameTimestampsRef.current = [];
    setHudFps(0);
    setConnecting(true);
    setConnected(false);
    setErrorText('');
    setInputError('');
    setStatusText(isEn ? 'Connecting via authenticated osmat-runner tunnel…' : '正在复用 osmat-runner 公网通道连接桌面…');

    const sleepInterruptible = (ms: number) =>
      new Promise<void>((resolve) => {
        if (cancelled) {
          resolve();
          return;
        }
        wakeResolverRef.current = resolve;
        wakeTimerRef.current = window.setTimeout(() => {
          wakeTimerRef.current = null;
          wakeResolverRef.current = null;
          resolve();
        }, ms);
      });

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) {
        wakeCaptureLoop();
      } else {
        idleStreakRef.current = 0;
        wakeCaptureLoop();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const leaveClosedWindow = () => {
      cancelPendingWindowSwitch();
      releaseInputsBeforeTransition();
      activeHwndRef.current = null;
      setActiveHwnd(null);
      onToastRef.current(isEn ? 'Target window closed; switched to full desktop.' : '目标窗口已关闭，已自动切换回整屏桌面');
    };

    const runLoop = async () => {
      const infoRes = await fetchRunnerDesktopScreenInfo(runnerId, ctrl.signal, isEn);
      if (cancelled) return;
      if (!infoRes.ok) {
        setConnecting(false);
        setConnected(false);
        setErrorText(infoRes.error || (isEn ? 'Failed to connect remote desktop' : '连接远端桌面失败'));
        return;
      }

      setStatusText(isEn ? 'Loading first desktop frame…' : '正在拉取首帧桌面画面…');
      void refreshWindows();

      let streamOpened = false;
      const stream = new DesktopStream({
        runnerId,
        signal: ctrl.signal,
        config: { hwnd: activeHwndRef.current ?? 0, max_width: streamMaxWidth(qualityRef.current), fps: 60 },
        getCanvas: () => canvasRef.current,
        ...guardDesktopStreamCallbacks(() => !cancelled, {
          onReady: () => {
            streamOpened = true;
            setConnecting(false);
            setConnected(true);
            setStreaming(true);
            setStatusText('');
          },
          onReconnecting: setReconnecting,
          onStats: ({ fps, rttMs: rtt }) => {
            setHudFps(fps);
            setRttMs(rtt);
          },
          onInputError: (code) => setInputError(describeDesktopError(code, isEn)),
          onWindowLost: () => {
            leaveClosedWindow();
            void refreshWindows();
          },
        }),
      });
      streamRef.current = stream;
      const outcome = await stream.run();
      if (streamRef.current === stream) streamRef.current = null;
      if (cancelled) return;
      setStreaming(false);
      setReconnecting(false);
      if (outcome.kind === 'failed') {
        setConnecting(false);
        setConnected(false);
        setErrorText(isEn ? 'Remote desktop stream interrupted' : '远端桌面画面中断，请检查网络后重试');
        return;
      }

      // Older runners and browsers without WebCodecs keep the per-frame JPEG path.
      frameTimestampsRef.current = [];
      setHudFps(0);
      let consecutiveErrors = 0;
      let didOpen = streamOpened;
      let emaRttMs = 0;
      let autoDownscaled = false;

      while (!cancelled) {
        if (typeof document !== 'undefined' && document.hidden) {
          await untilVisible(ctrl.signal);
          if (cancelled) break;
          idleStreakRef.current = 0;
          continue;
        }
        const preset = qualityRef.current;
        const maxWidth = autoDownscaled
          ? (preset === 'hd' ? 960 : 640)
          : (preset === 'hd' ? 1440 : (mobileControlsRef.current ? 840 : 1024));
        const jpegQuality = autoDownscaled ? (preset === 'hd' ? 60 : 46) : (preset === 'hd' ? 74 : 58);
        const started = performance.now();
        const capturedWindow = activeHwndRef.current;
        const requestEpoch = frameEpochRef.current;
        const inputAckAtStart = inputAckSeqRef.current;
        const reqCtrl = new AbortController();
        captureAbortRef.current = reqCtrl;
        let frameRes;
        try {
          frameRes = await captureRunnerDesktopFrame(
            runnerId,
            { maxWidth, quality: jpegQuality, hwnd: capturedWindow ?? undefined, lastHash: lastHashRef.current || undefined },
            AbortSignal.any([ctrl.signal, reqCtrl.signal]), isEn,
          );
        } finally {
          if (captureAbortRef.current === reqCtrl) {
            captureAbortRef.current = null;
          }
        }
        if (cancelled) break;
        if (reqCtrl.signal.aborted || requestEpoch !== frameEpochRef.current || capturedWindow !== activeHwndRef.current) {
          continue;
        }

        if (!frameRes.ok || !frameRes.data) {
          if (shouldFallbackToFullScreenCapture(capturedWindow, frameRes)) {
            leaveClosedWindow();
            lastHashRef.current = '';
            idleStreakRef.current = 0;
            consecutiveErrors = 0;
            void refreshWindows();
            continue;
          }
          consecutiveErrors += 1;
          const maxErrs = didOpen ? 6 : 2;
          if (consecutiveErrors >= maxErrs) {
            setConnecting(false);
            setConnected(false);
            setErrorText(frameRes.error || (isEn ? 'Remote desktop stream interrupted' : '远端桌面画面中断'));
            break;
          }
          const backoff = Math.min(4_000, 500 * 2 ** (consecutiveErrors - 1));
          const waitMs = Math.round(backoff * (0.5 + Math.random() * 0.5));
          await new Promise<void>((resolve) => {
            if (cancelled || ctrl.signal.aborted) { resolve(); return; }
            const onAbort = () => { window.clearTimeout(t); resolve(); };
            const t = window.setTimeout(() => { ctrl.signal.removeEventListener('abort', onAbort); resolve(); }, waitMs);
            ctrl.signal.addEventListener('abort', onAbort, { once: true });
          });
          continue;
        }

        consecutiveErrors = 0;
        const elapsed = Math.max(1, Math.round(performance.now() - started));
        const frame = frameRes.data;
        if (!frame.unchanged) {
          const sample = Math.min(elapsed, 5_000);
          emaRttMs = emaRttMs === 0 ? sample : emaRttMs * 0.7 + sample * 0.3;
          if (emaRttMs > 900) autoDownscaled = true;
          else if (emaRttMs < 400) autoDownscaled = false;
        }
        setRttMs(elapsed);

        let didDraw = false;
        let decodeFailed = false;
        const decodeAndCommit = async (canvas: HTMLCanvasElement, jpegBase64: string, hash: string, seq: number) => {
          try {
            const drawn = await drawJpegBase64ToCanvas(
              canvas,
              jpegBase64,
              () => !cancelled && requestEpoch === frameEpochRef.current && seq === drawSeqRef.current,
            );
            if (drawn) {
              didDraw = true;
              if (hash) lastHashRef.current = hash;
            }
          } catch {
            decodeFailed = true;
            if (requestEpoch === frameEpochRef.current) lastHashRef.current = '';
          }
        };

        if (!didOpen) {
          didOpen = true;
          if (frame.jpegBase64) {
            const seq = ++drawSeqRef.current;
            if (canvasRef.current) {
              await decodeAndCommit(canvasRef.current, frame.jpegBase64, frame.hash, seq);
            } else {
              pendingFirstFrameRef.current = { jpegBase64: frame.jpegBase64, hash: frame.hash, epoch: requestEpoch, seq };
            }
          } else if (!frame.unchanged) {
            decodeFailed = true;
            if (requestEpoch === frameEpochRef.current) lastHashRef.current = '';
          }
          setConnecting(false);
          setConnected(true);
          setStatusText('');
        } else if (!frame.unchanged) {
          if (frame.jpegBase64 && canvasRef.current) {
            await decodeAndCommit(canvasRef.current, frame.jpegBase64, frame.hash, ++drawSeqRef.current);
          } else {
            decodeFailed = true;
            if (requestEpoch === frameEpochRef.current) lastHashRef.current = '';
          }
        }

        if (cancelled) break;
        if (requestEpoch !== frameEpochRef.current) continue;

        syncHudFps(performance.now(), didDraw);

        // Fast cadence while screen is actively changing; skip idle backoff if input was applied mid-capture.
        const { nextIdleStreak, delayMs } = computeCaptureLoopDelay(
          Boolean(frame.unchanged),
          decodeFailed,
          elapsed,
          idleStreakRef.current,
          inputAckSeqRef.current !== inputAckAtStart,
        );
        idleStreakRef.current = nextIdleStreak;
        if (delayMs <= 0 || (typeof document !== 'undefined' && document.hidden)) continue;
        await sleepInterruptible(delayMs);
      }
    };

    void runLoop();

    return () => {
      cancelled = true;
      frameEpochRef.current += 1;
      pendingFirstFrameRef.current = null;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      captureAbortRef.current?.abort();
      captureAbortRef.current = null;
      cancelPendingWindowSwitch();
      windowsRefreshSeqRef.current += 1;
      windowsRefreshAbortRef.current?.abort();
      windowsRefreshAbortRef.current = null;
      clipboardSyncSeqRef.current += 1;
      clipboardSyncAbortRef.current?.abort();
      clipboardSyncAbortRef.current = null;
      ctrl.abort();
      streamRef.current = null;
      wakeCaptureLoop();
      cancelPendingInputs();
      surfaceControlRef.current?.releaseAllInputs();
      resetSessionState();
    };
  }, [cancelPendingInputs, cancelPendingWindowSwitch, isEn, refreshWindows, releaseInputsBeforeTransition, runnerId, sessionNonce, syncHudFps, wakeCaptureLoop]);

  const handleSendInput = useCallback(
    (input: RunnerDesktopInputPayload) => {
      idleStreakRef.current = 0;
      const hwnd = activeHwndRef.current;
      if (streamRef.current) {
        const stream = streamRef.current;
        return stream.sendInput(hwnd ? { ...input, hwnd } : input).then((delivered) => {
          if (delivered && input.kind !== 'move' && overlayRef.current && streamRef.current === stream) {
            setInputError('');
          }
          return delivered;
        });
      }
      const isRelease = input.kind === 'mouseup';
      const epoch = inputEpochRef.current;
      let wheelEntry: PendingStageWheel | null = null;
      if (input.kind === 'wheel') {
        const next = coalesceStageWheelInput(pendingWheelRef.current, input, hwnd, epoch);
        pendingWheelRef.current = next.entry;
        if (next.merged) return inputQueue.current;
        wheelEntry = next.entry;
      } else {
        pendingWheelRef.current = null;
        if (input.kind === 'move') latestMove.current = input;
      }
      inputQueue.current = inputQueue.current.then(async () => {
        if (wheelEntry && pendingWheelRef.current === wheelEntry) pendingWheelRef.current = null;
        if (!runnerId || (!isRelease && (hwnd !== activeHwndRef.current || !overlayRef.current))) return false;
        if (!isRelease && (epoch !== inputEpochRef.current || (typeof document !== 'undefined' && document.hidden))) {
          return false;
        }
        const activeInput = wheelEntry ? wheelEntry.payload : input;
        if (activeInput.kind === 'move' && activeInput !== latestMove.current) return false;
        if (activeInput.kind === 'wheel' && (activeInput.delta_x ?? 0) === 0 && (activeInput.delta_y ?? 0) === 0) {
          return true;
        }
        let signal: AbortSignal | undefined;
        if (!isRelease) {
          let controller = inputAbortRef.current;
          if (!controller || controller.signal.aborted) {
            controller = new AbortController();
            inputAbortRef.current = controller;
          }
          signal = controller.signal;
        }
        const result = await sendRunnerDesktopInput(runnerId, hwnd ? { ...activeInput, hwnd } : activeInput, signal, isEn);
        if (!isRelease && (result.aborted || result.error === 'aborted' || epoch !== inputEpochRef.current)) {
          return false;
        }
        if (!result.ok || !result.data?.applied) {
          if (overlayRef.current && !(isRelease && result.errorCode === 'window_not_found')) {
            setInputError(result.error || (isEn ? 'Remote input failed' : '远端输入失败'));
          }
          return false;
        }
        if (overlayRef.current) {
          if (activeInput.kind !== 'move') setInputError('');
          inputAckSeqRef.current += 1;
          idleStreakRef.current = 0;
          wakeCaptureLoop();
        }
        return true;
      });
      return inputQueue.current;
    },
    [isEn, runnerId, wakeCaptureLoop],
  );

  const handleSelectFullScreen = useCallback(() => {
    cancelPendingWindowSwitch();
    releaseInputsBeforeTransition();
    activeHwndRef.current = null;
    setActiveHwnd(null);
    setInputError('');
    setWindowsDrawerOpen(false);
    streamRef.current?.updateConfig({ hwnd: 0 });
    interruptCapture();
  }, [cancelPendingWindowSwitch, interruptCapture, releaseInputsBeforeTransition]);

  const toggleWindows = () => {
    setPanel(null);
    setInputError('');
    if (!windowsDrawerOpen) void refreshWindows();
    setWindowsDrawerOpen(!windowsDrawerOpen);
  };

  const handleSelectWindow = useCallback(
    async (win: RunnerDesktopWindow) => {
      if (!runnerId) return;
      const seq = ++windowSwitchSeqRef.current;
      windowSwitchAbortRef.current?.abort();
      const ctrl = new AbortController();
      windowSwitchAbortRef.current = ctrl;
      try {
        const result = await focusRunnerDesktopWindow(runnerId, win.hwnd, ctrl.signal, isEn);
        if (!isLatestRequest(seq, windowSwitchSeqRef.current, ctrl.signal, mountedRef.current)) return;
        if (!result.ok || !result.data?.focused) {
          setInputError(result.error || (isEn ? 'Cannot focus window' : '无法切换到该窗口'));
          return;
        }
        releaseInputsBeforeTransition();
        activeHwndRef.current = win.hwnd;
        setActiveHwnd(win.hwnd);
        setInputError('');
        setWindowsDrawerOpen(false);
        streamRef.current?.updateConfig({ hwnd: win.hwnd });
        interruptCapture();
      } finally {
        if (windowSwitchAbortRef.current === ctrl) {
          windowSwitchAbortRef.current = null;
        }
      }
    },
    [interruptCapture, isEn, releaseInputsBeforeTransition, runnerId],
  );

  const handleSyncClipboard = useCallback(async () => {
    if (!runnerId) return;
    const seq = ++clipboardSyncSeqRef.current;
    clipboardSyncAbortRef.current?.abort();
    const ctrl = new AbortController();
    clipboardSyncAbortRef.current = ctrl;
    try {
      const isCurrent = () => isLatestRequest(seq, clipboardSyncSeqRef.current, ctrl.signal, mountedRef.current);
      const toast = await syncRunnerDesktopClipboard(runnerId, isEn, ctrl.signal, isCurrent);
      if (toast && isCurrent()) onToastRef.current(toast);
    } finally {
      if (clipboardSyncAbortRef.current === ctrl) clipboardSyncAbortRef.current = null;
    }
  }, [isEn, runnerId]);

  const deviceLabel = formatDeviceTargetLabel(target);
  const activeWindow = activeHwnd ? windows.find((w) => w.hwnd === activeHwnd) : null;
  const activeTitle = activeWindow?.title || (isEn ? `${deviceLabel} · Full Desktop` : `${deviceLabel} · 整屏桌面`);
  const linkBadgeText = formatRunnerRemoteBadge(rttMs, hudFps, quality, isEn);

  return (
    <div
      ref={overlayRef}
      className="rd-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? `${deviceLabel} Remote Control` : `${deviceLabel} 远程操控`}
    >
      <RemoteDesktopTopbar
        activeTitle={activeTitle}
        hostLabel={deviceLabel}
        disambiguator={target.disambiguator}
        linkBadgeText={linkBadgeText}
        connected={connected}
        isMobile={mobileControls}
        quality={quality}
        isEn={isEn}
        onToggleWindows={toggleWindows}
        onFullScreen={handleSelectFullScreen}
        onToggleQuality={() => {
          const nextQuality: RemoteQualityPreset = qualityRef.current === 'hd' ? 'smooth' : 'hd';
          qualityRef.current = nextQuality;
          setQuality(nextQuality);
          streamRef.current?.updateConfig({ max_width: streamMaxWidth(nextQuality) });
          interruptCapture();
        }}
        onSendShortcut={shortcut => handleSendInput({ kind: 'key', key: shortcut === 'esc' ? 'Escape' : 'Meta', state: 'press' })}
        onSyncClipboard={() => void handleSyncClipboard()}
        onClose={() => {
          cancelPendingInputs();
          surfaceControlRef.current?.releaseAllInputs();
          releaseCanvasBacking();
          onClose();
        }}
        closeButtonRef={closeButtonRef}
      />

      <div className="rd-stage-body">
        {!connected ? (
          <RemoteDesktopStatusCard
            deviceName={deviceLabel}
            connecting={connecting}
            statusText={statusText}
            errorText={errorText}
            isEn={isEn}
            onRetry={() => setSessionNonce((n) => n + 1)}
            onClose={() => {
              cancelPendingInputs();
              onClose();
            }}
          />
        ) : (
          <>
            <RemoteDesktopStageBanners
              inputError={inputError}
              reconnecting={reconnecting}
              isEn={isEn}
              onDismissInputError={() => setInputError('')}
            />
            {windowsDrawerOpen ? (
              <RemoteDesktopWindowsDrawer
                windows={windows}
                activeHwnd={activeHwnd}
                isEn={isEn}
                onRefresh={() => void refreshWindows()}
                onSelectFullScreen={handleSelectFullScreen}
                onSelectWindow={(win) => void handleSelectWindow(win)}
              />
            ) : null}
            <RemoteDesktopCanvasSurface
              streaming={streaming}
              canvasRef={canvasRef}
              surfaceControlRef={surfaceControlRef}
              gestureMode={gestureMode}
              isEn={isEn}
              onSendInput={handleSendInput}
              onReleaseFocus={() => closeButtonRef.current?.focus()}
            />
          </>
        )}
      </div>

      {connected && mobileControls ? (
        <RemoteDesktopMobileDock
          panel={panel}
          landscape={landscape}
          gestureMode={gestureMode}
          isEn={isEn}
          onToggleWindows={toggleWindows}
          onToggleLandscape={() => void toggleLandscape()}
          onPanel={(next) => {
            setWindowsDrawerOpen(false);
            setPanel(panel === next ? null : next);
            if (next === 'mouse') setGestureMode('trackpad');
          }}
          onCycleGesture={() => {
            setPanel(null);
            setGestureMode((mode) => mode === 'direct' ? 'scroll' : mode === 'scroll' ? 'trackpad' : 'direct');
          }}
          onSendInput={handleSendInput}
          onSyncClipboard={() => void handleSyncClipboard()}
          onMouse={(action) => surfaceControlRef.current?.sendMouse(action)}
        />
      ) : null}
    </div>
  );
}
