/** Landscape lock for touch remote control, via the Android bridge or the web Screen Orientation API. Author: Tanner */
import { useEffect, useRef, useState, type RefObject } from 'react';

type LockableOrientation = ScreenOrientation & { lock?: (mode: 'landscape') => Promise<void> };

function exitOverlayFullscreen(overlay: HTMLDivElement | null): void {
  if (overlay && document.fullscreenElement === overlay) {
    void Promise.resolve(document.exitFullscreen?.()).catch(() => {});
  }
}

export function useRemoteLandscape(
  mobileControls: boolean,
  overlayRef: RefObject<HTMLDivElement | null>,
  isEn: boolean,
  onToast: (msg: string) => void,
): { landscape: boolean; toggleLandscape: () => Promise<void> } {
  const [landscape, setLandscape] = useState(false);
  const landscapeRef = useRef(landscape);
  landscapeRef.current = landscape;
  const mountedRef = useRef(true);
  const opSeqRef = useRef(0);
  const orientationBridge = (window as Window & { OsmatAndroidBridge?: { setRemoteLandscape?: (enabled: boolean) => void } }).OsmatAndroidBridge;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opSeqRef.current += 1;
    };
  }, []);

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
    const orientation = screen.orientation as LockableOrientation | undefined;
    const overlay = overlayRef.current;
    const initSeq = ++opSeqRef.current;
    let disposed = false;
    void orientation?.lock?.('landscape').then(() => {
      if (disposed || !mountedRef.current || initSeq !== opSeqRef.current) orientation?.unlock?.();
      else setLandscape(true);
    }).catch(() => {
      if (!disposed && mountedRef.current && initSeq === opSeqRef.current) setLandscape(false);
    });
    const onFullscreenChange = () => {
      if (!landscapeRef.current || document.fullscreenElement === overlayRef.current) return;
      orientation?.unlock?.();
      setLandscape(false);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      disposed = true;
      opSeqRef.current += 1;
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      orientation?.unlock?.();
      exitOverlayFullscreen(overlay);
    };
  }, [mobileControls, orientationBridge, overlayRef]);

  const toggleLandscape = async () => {
    if (orientationBridge?.setRemoteLandscape) {
      orientationBridge.setRemoteLandscape(!landscape);
      setLandscape(!landscape);
      return;
    }
    const seq = ++opSeqRef.current;
    const orientation = screen.orientation as LockableOrientation | undefined;
    const overlay = overlayRef.current;
    const rollbackIfStale = () => {
      if (mountedRef.current && seq === opSeqRef.current) return false;
      orientation?.unlock?.();
      exitOverlayFullscreen(overlay);
      return true;
    };
    if (landscape) {
      orientation?.unlock?.();
      if (overlay && document.fullscreenElement === overlay) {
        try {
          await document.exitFullscreen?.();
        } catch { /* ignore */ }
      }
      if (!mountedRef.current || seq !== opSeqRef.current) return;
      setLandscape(false);
      return;
    }
    try {
      if (!document.fullscreenElement) await overlay?.requestFullscreen?.();
      if (rollbackIfStale()) return;
      if (!orientation?.lock) throw new Error('orientation_lock_unsupported');
      await orientation.lock('landscape');
      if (rollbackIfStale()) return;
    } catch {
      if (rollbackIfStale()) return;
      exitOverlayFullscreen(overlay);
      onToast(isEn ? 'Rotate your device to landscape.' : '当前浏览器无法锁定横屏，请旋转设备。');
      return;
    }
    setLandscape(true);
  };

  return { landscape, toggleLandscape };
}
