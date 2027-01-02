/**
 * Compact search-jump indicator badge (`SearchHitBadge.tsx`).
 * Author: Tanner
 */
import { IconClose } from './Icons';

export function SearchHitBadge({
  isEn,
  onDismiss,
}: {
  isEn: boolean;
  onDismiss?: () => void;
}) {
  return (
    <span className="search-hit-badge">
      <span>{isEn ? 'Search match' : '搜索定位结果'}</span>
      {onDismiss ? (
        <button
          type="button"
          className="search-hit-dismiss"
          aria-label={isEn ? 'Clear search highlight' : '清除搜索定位'}
          onClick={onDismiss}
        >
          <IconClose size={11} />
        </button>
      ) : null}
    </span>
  );
}
