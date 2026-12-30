/**
 * Trigger a refresh callback only when cached-hidden Settings transitions from closed to open.
 * Author: Tanner
 */
import { useEffect, useRef } from 'react';

export function useSettingsReopenRefresh(
  settingsOpen: boolean,
  onReopen: () => void,
): void {
  const prevOpenRef = useRef(settingsOpen);
  const onReopenRef = useRef(onReopen);
  onReopenRef.current = onReopen;

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = settingsOpen;
    if (!wasOpen && settingsOpen) {
      onReopenRef.current();
    }
  }, [settingsOpen]);
}
