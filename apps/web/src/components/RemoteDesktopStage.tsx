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
  writeRunnerDesktopClipboard,
  type RunnerDesktopInputPayload,
  type RunnerDesktopWindow,
} from '../lib/remoteDesktopClient';
import {
  formatRunnerRemoteBadge,
  type RemoteQualityPreset,
  type TouchGestureMode,
} from '../lib/remoteDesktopInput';
import type { ActiveDeviceDetailTarget } from '../state/useRemoteDesktopStore';
import { registerOverlayBackHandler } from './Primitives';
import { RemoteDesktopCanvasSurface, type RemoteDesktopSurfaceHandle } from './RemoteDesktopCanvasSurface';
import {
  RemoteDesktopMobileDock,
  RemoteDesktopStatusCard,
  RemoteDesktopTopbar,
  RemoteDesktopWindowsDrawer,
} from './RemoteDesktopStageChrome';

export interface RemoteDesktopStageProps {
  target: ActiveDeviceDetailTarget;
  isMobile: boolean;
  isEn: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
}

async function drawJpegBase64ToCanvas(canvas: HTMLCanvasElement, jpegBase64: string): Promise<void> {
  const draw = (source: ImageBitmap | HTMLImageElement, width: number, height: number) => {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.parentElement?.style.setProperty('--rd-ratio', String(width / height));
    canvas.getContext('2d')?.drawImage(source, 0, 0, width, height);
  };
  const binary = atob(jpegBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    try {
      draw(bmp, bmp.width, bmp.height);
    } finally {
      bmp.close();
    }
    return;
  }
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        draw(img, img.naturalWidth, img.naturalHeight);
        resolve();
      };
      img.onerror = () => reject(new Error('image_decode_failed'));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function RemoteDesktopStage({ target, isMobile, isEn, onClose, onToast }: RemoteDesktopStageProps) {
  const runnerId = target.runnerId?.trim() ?? '';
  const [mobileControls] = useState(() => isMobile || window.matchMedia('(pointer: coarse)').matches);
  const [panel, setPanel] = useState<'keys' | 'mouse' | null>(null);
  const [landscape, setLandscape] = useState(false);
  const orientationBridge = (window as Window & { OsmatAndroidBridge?: { setRemoteLandscape?: (enabled: boolean) => void } }).OsmatAndroidBridge;
  const [connecting, setConnecting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [errorText, setErrorText] = useState('');
  const [inputError, setInputError] = useState('');
  const inputQueue = useRef(Promise.resolve(true));
  const inputEpochRef = useRef(0);
  const inputAbortRef = useRef<AbortController | null>(null);
  const latestMove = useRef<RunnerDesktopInputPayload | null>(null);
  const [windows, setWindows] = useState<RunnerDesktopWindow[]>([]);
  const [activeHwnd, setActiveHwnd] = useState<number | null>(null);
  const [windowsDrawerOpen, setWindowsDrawerOpen] = useState(false);
  const [quality, setQuality] = useState<RemoteQualityPreset>(mobileControls ? 'smooth' : 'hd');
  const [gestureMode, setGestureMode] = useState<TouchGestureMode>('direct');
  const [rttMs, setRttMs] = useState(0);
  const [hudFps, setHudFps] = useState(0);
  const [sessionNonce, setSessionNonce] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const surfaceControlRef = useRef<RemoteDesktopSurfaceHandle | null>(null);
  const activeHwndRef = useRef<number | null>(null);
  const qualityRef = useRef<RemoteQualityPreset>(quality);
  const lastHashRef = useRef<string>('');
  const pendingFirstFrameRef = useRef<string | null>(null);
  const wakeTimerRef = useRef<number | null>(null);
  const wakeResolverRef = useRef<(() => void) | null>(null);

  activeHwndRef.current = activeHwnd;
  qualityRef.current = quality;

  useEffect(() => {
    if (!mobileControls) return;
    if (orientationBridge?.setRemoteLandscape) {
      orientationBridge.setRemoteLandscape(true);
      setLandscape(true);
      const restore = () => orientationBridge.setRemoteLandscape?.(false);
      window.addEventListener('pagehide', restore);
      return () => {
        window.removeEventListener('pagehide', restore);
        restore();
      };
    }
    const orientation = screen.orientation as ScreenOrientation & { lock?: (mode: 'landscape') => Promise<void> };
    const overlay = overlayRef.current;
    let disposed = false;
    void orientation?.lock?.('landscape').then(() => {
      if (disposed) orientation.unlock();
      else setLandscape(true);
    }).catch(() => setLandscape(false));
    return () => {
      disposed = true;
      orientation?.unlock?.();
      if (overlay && document.fullscreenElement === overlay) void document.exitFullscreen();
    };
  }, [mobileControls, orientationBridge]);

  const toggleLandscape = async () => {
    if (orientationBridge?.setRemoteLandscape) {
      orientationBridge.setRemoteLandscape(!landscape);
    } else {
      const orientation = screen.orientation as ScreenOrientation & { lock: (mode: 'landscape') => Promise<void> };
      if (landscape) {
        orientation.unlock();
        if (document.fullscreenElement === overlayRef.current) await document.exitFullscreen();
      } else {
        try {
          if (!document.fullscreenElement) await overlayRef.current?.requestFullscreen();
          await orientation.lock('landscape');
        } catch {
          if (document.fullscreenElement && document.fullscreenElement === overlayRef.current) await document.exitFullscreen();
          onToast(isEn ? 'Rotate your device to landscape.' : '当前浏览器无法锁定横屏，请旋转设备。');
          return;
        }
      }
    }
    setLandscape(!landscape);
  };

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
    inputAbortRef.current?.abort();
    inputAbortRef.current = null;
  }, []);

  useEffect(() => {
    const onBlur = () => cancelPendingInputs();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        cancelPendingInputs();
      }
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [cancelPendingInputs]);

  const refreshWindows = useCallback(async () => {
    if (!runnerId) return;
    const res = await fetchRunnerDesktopWindows(runnerId);
    if (res.ok && res.data) {
      setWindows(res.data);
    }
  }, [runnerId]);

  // Draw buffered first frame as soon as `<canvas>` mounts.
  useEffect(() => {
    if (!connected || !pendingFirstFrameRef.current || !canvasRef.current) return;
    const b64 = pendingFirstFrameRef.current;
    pendingFirstFrameRef.current = null;
    void drawJpegBase64ToCanvas(canvasRef.current, b64).catch(() => {});
  }, [connected]);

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
      onClose();
    });
  }, [cancelPendingInputs, onClose, panel, windowsDrawerOpen]);

  // Zero-config auto-connect + adaptive capture loop over authenticated Runner WS tunnel.
  useEffect(() => {
    if (!runnerId) {
      setConnecting(false);
      setConnected(false);
      setErrorText(isEn ? 'This workstation is not bound to osmat-runner yet.' : '该工作站尚未绑定 osmat-runner，无法建立远程操控。');
      return;
    }

    const ctrl = new AbortController();
    let cancelled = false;
    lastHashRef.current = '';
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

    const runLoop = async () => {
      const infoRes = await fetchRunnerDesktopScreenInfo(runnerId, ctrl.signal);
      if (cancelled) return;
      if (!infoRes.ok) {
        setConnecting(false);
        setConnected(false);
        setErrorText(infoRes.error || (isEn ? 'Failed to connect remote desktop' : '连接远端桌面失败'));
        return;
      }

      setStatusText(isEn ? 'Loading first desktop frame…' : '正在拉取首帧桌面画面…');
      void fetchRunnerDesktopWindows(runnerId, ctrl.signal).then((winRes) => {
        if (!cancelled && winRes.ok && winRes.data) setWindows(winRes.data);
      });

      let consecutiveErrors = 0;
      let frameTimestamps: number[] = [];
      let didOpen = false;
      let emaRttMs = 0;
      let autoDownscaled = false;

      while (!cancelled) {
        if (typeof document !== 'undefined' && document.hidden) {
          await sleepInterruptible(600);
          continue;
        }
        const preset = qualityRef.current;
        const maxWidth = autoDownscaled
          ? (preset === 'hd' ? 960 : 640)
          : (preset === 'hd' ? 1440 : (mobileControls ? 840 : 1024));
        const jpegQuality = autoDownscaled
          ? (preset === 'hd' ? 60 : 46)
          : (preset === 'hd' ? 74 : 58);
        const started = performance.now();
        const capturedWindow = activeHwndRef.current;
        const frameRes = await captureRunnerDesktopFrame(
          runnerId,
          {
            maxWidth,
            quality: jpegQuality,
            hwnd: capturedWindow ?? undefined,
            lastHash: lastHashRef.current || undefined,
          },
          ctrl.signal,
        );
        if (cancelled) break;
        if (capturedWindow !== activeHwndRef.current) continue;

        if (!frameRes.ok || !frameRes.data) {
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

        if (frame.hash) lastHashRef.current = frame.hash;

        if (!didOpen) {
          didOpen = true;
          if (frame.jpegBase64) {
            if (canvasRef.current) {
              await drawJpegBase64ToCanvas(canvasRef.current, frame.jpegBase64).catch(() => {});
            } else {
              pendingFirstFrameRef.current = frame.jpegBase64;
            }
          }
          setConnecting(false);
          setConnected(true);
          setStatusText('');
        } else if (!frame.unchanged && frame.jpegBase64 && canvasRef.current) {
          await drawJpegBase64ToCanvas(canvasRef.current, frame.jpegBase64).catch(() => {});
        }

        const now = performance.now();
        frameTimestamps.push(now);
        frameTimestamps = frameTimestamps.filter((t) => now - t <= 2000);
        setHudFps(Math.max(1, Math.round(frameTimestamps.length / 2)));

        // Fast cadence while screen is actively changing; low-bandwidth pause when idle.
        const nextDelayMs = frame.unchanged ? 340 : Math.max(60, Math.min(220, Math.round(elapsed * 0.45)));
        await sleepInterruptible(nextDelayMs);
      }
    };

    void runLoop();

    return () => {
      cancelled = true;
      ctrl.abort();
      wakeCaptureLoop();
      cancelPendingInputs();
      surfaceControlRef.current?.releaseAllInputs();
    };
  }, [cancelPendingInputs, isEn, mobileControls, runnerId, sessionNonce, wakeCaptureLoop]);

  const handleSendInput = useCallback(
    (input: RunnerDesktopInputPayload) => {
      const hwnd = activeHwndRef.current;
      const isRelease = input.kind === 'mouseup';
      const epoch = inputEpochRef.current;
      if (input.kind === 'move') latestMove.current = input;
      inputQueue.current = inputQueue.current.then(async () => {
        if (!runnerId || hwnd !== activeHwndRef.current || (!overlayRef.current && !isRelease)) return false;
        if (!isRelease && (epoch !== inputEpochRef.current || (typeof document !== 'undefined' && document.hidden))) {
          return false;
        }
        if (input.kind === 'move' && input !== latestMove.current) return false;
        let signal: AbortSignal | undefined;
        if (!isRelease) {
          let controller = inputAbortRef.current;
          if (!controller || controller.signal.aborted) {
            controller = new AbortController();
            inputAbortRef.current = controller;
          }
          signal = controller.signal;
        }
        const result = await sendRunnerDesktopInput(runnerId, hwnd ? { ...input, hwnd } : input, signal);
        if (!isRelease && (result.error === 'aborted' || epoch !== inputEpochRef.current)) {
          return false;
        }
        if (!result.ok || !result.data?.applied) {
          if (overlayRef.current) {
            setInputError(result.error || (isEn ? 'Remote input failed' : '远端输入失败'));
          }
          return false;
        }
        if (overlayRef.current) {
          if (input.kind !== 'move') setInputError('');
          wakeCaptureLoop();
        }
        return true;
      });
      return inputQueue.current;
    },
    [isEn, runnerId, wakeCaptureLoop],
  );

  const handleSelectFullScreen = useCallback(() => {
    setActiveHwnd(null);
    setInputError('');
    lastHashRef.current = '';
    setWindowsDrawerOpen(false);
    wakeCaptureLoop();
  }, [wakeCaptureLoop]);

  const toggleWindows = () => {
    setPanel(null);
    setInputError('');
    if (!windowsDrawerOpen) void refreshWindows();
    setWindowsDrawerOpen(!windowsDrawerOpen);
  };

  const handleSelectWindow = useCallback(
    async (win: RunnerDesktopWindow) => {
      if (!runnerId) return;
      const result = await focusRunnerDesktopWindow(runnerId, win.hwnd);
      if (!result.ok || !result.data?.focused) {
        setInputError(result.error || (isEn ? 'Cannot focus window' : '无法切换到该窗口'));
        return;
      }
      setActiveHwnd(win.hwnd);
      setInputError('');
      lastHashRef.current = '';
      setWindowsDrawerOpen(false);
      wakeCaptureLoop();
    },
    [isEn, runnerId, wakeCaptureLoop],
  );

  const handleSyncClipboard = useCallback(async () => {
    if (!runnerId) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        onToast(isEn ? 'Local clipboard is empty' : '当前剪贴板为空');
        return;
      }
      const res = await writeRunnerDesktopClipboard(runnerId, text);
      if (res.ok) {
        onToast(isEn ? 'Clipboard sent to remote PC' : '已同步剪贴板至远端电脑');
      } else {
        onToast(res.error || (isEn ? 'Failed to send clipboard' : '同步剪贴板失败'));
      }
    } catch {
      onToast(isEn ? 'Clipboard permission denied' : '浏览器未授予剪贴板读取权限');
    }
  }, [isEn, onToast, runnerId]);

  const activeWindow = activeHwnd ? windows.find((w) => w.hwnd === activeHwnd) : null;
  const activeTitle = activeWindow?.title || (isEn ? `${target.deviceName} · Full Desktop` : `${target.deviceName} · 整屏桌面`);
  const linkBadgeText = formatRunnerRemoteBadge(rttMs, hudFps, quality, isEn);

  return (
    <div
      ref={overlayRef}
      className="rd-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? `${target.deviceName} Remote Control` : `${target.deviceName} 远程操控`}
    >
      <RemoteDesktopTopbar
        activeTitle={activeTitle}
        linkBadgeText={linkBadgeText}
        connected={connected}
        isMobile={mobileControls}
        quality={quality}
        isEn={isEn}
        onToggleWindows={toggleWindows}
        onFullScreen={handleSelectFullScreen}
        onToggleQuality={() => {
          setQuality((q) => (q === 'hd' ? 'smooth' : 'hd'));
          lastHashRef.current = '';
          wakeCaptureLoop();
        }}
        onSendShortcut={shortcut => handleSendInput({ kind: 'key', key: shortcut === 'esc' ? 'Escape' : 'Meta', state: 'press' })}
        onSyncClipboard={() => void handleSyncClipboard()}
        onClose={() => {
          cancelPendingInputs();
          surfaceControlRef.current?.releaseAllInputs();
          onClose();
        }}
      />

      <div className="rd-stage-body">
        {!connected ? (
          <RemoteDesktopStatusCard
            deviceName={target.deviceName}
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
            {inputError ? (
              <button type="button" className="rd-input-error" onClick={() => setInputError('')} aria-live="polite">
                {inputError}
              </button>
            ) : null}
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
              canvasRef={canvasRef}
              surfaceControlRef={surfaceControlRef}
              gestureMode={gestureMode}
              isEn={isEn}
              onSendInput={handleSendInput}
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
