/** Landscape lock for touch remote control, via the Android bridge or the web Screen Orientation API. Author: Tanner */
import { useEffect, useState, type RefObject } from 'react';

export function useRemoteLandscape(
  mobileControls: boolean,
  overlayRef: RefObject<HTMLDivElement | null>,
  isEn: boolean,
  onToast: (msg: string) => void,
): { landscape: boolean; toggleLandscape: () => Promise<void> } {
  const [landscape, setLandscape] = useState(false);
  const orientationBridge = (window as Window & { OsmatAndroidBridge?: { setRemoteLandscape?: (enabled: boolean) => void } }).OsmatAndroidBridge;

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
  }, [mobileControls, orientationBridge, overlayRef]);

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

  return { landscape, toggleLandscape };
}
