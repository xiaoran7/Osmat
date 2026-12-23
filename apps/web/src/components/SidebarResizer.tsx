import { useRef, type PointerEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH, RIGHT_SIDEBAR_MAX_WIDTH, RIGHT_SIDEBAR_MIN_WIDTH,
} from '../state/useProductStoreAux';

export function SidebarResizer({ side, width, onResize }: {
  side: 'left' | 'right';
  width: number;
  onResize: (width: number) => void;
}) {
  const { locale } = useI18n();
  const drag = useRef<{ id: number; x: number; width: number; zoom: number } | null>(null);
  const right = side === 'right';
  const direction = right ? -1 : 1;
  const min = right ? RIGHT_SIDEBAR_MIN_WIDTH : 248;
  const max = right ? RIGHT_SIDEBAR_MAX_WIDTH : 400;
  const label = right
    ? (locale === 'en' ? 'Resize context sidebar' : '调整右侧栏宽度')
    : (locale === 'en' ? 'Resize sidebar' : '调整侧栏宽度');

  const resize = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    const delta = direction * (event.clientX - start.x) / start.zoom;
    // A narrower viewport must not snap a previously saved width on pointer-down.
    const limit = right ? Math.min(max, Math.max(start.width, Math.floor(window.innerWidth * 0.56 / start.zoom))) : max;
    const next = Math.max(min, Math.min(limit, Math.round(start.width + delta)));
    event.currentTarget.parentElement!.style.width = `${next}px`;
    if (event.type === 'pointerup') {
      drag.current = null;
      onResize(next);
    }
  };

  return (
    <div role="separator" tabIndex={0} aria-orientation="vertical"
      className={right ? 'context-sidebar-resizer' : 'remote-sidebar-resizer'}
      aria-label={label} aria-controls={right ? 'osmat-context-sidebar' : 'osmat-remote-sidebar'}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
      title={locale === 'en' ? 'Drag to resize, double-click to reset' : '拖动调整宽度，双击恢复默认宽度'}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, width, zoom: getActiveCssZoom() };
      }}
      onPointerMove={resize}
      onPointerUp={resize}
      onLostPointerCapture={event => {
        if (drag.current?.id !== event.pointerId) return;
        drag.current = null;
        event.currentTarget.parentElement!.style.width = `${width}px`;
      }}
      onDoubleClick={() => onResize(right ? RIGHT_SIDEBAR_DEFAULT_WIDTH : 280)}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const delta = direction * (event.key === 'ArrowLeft' ? -16 : 16);
        onResize(Math.max(min, Math.min(max, width + delta)));
      }} />
  );
}
