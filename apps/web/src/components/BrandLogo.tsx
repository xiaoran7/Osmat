import { publicAssetUrl } from '../lib/platformGateway';

export interface BrandLogoProps {
  size?: number;
  variant?: 'badge' | 'mark' | 'mono';
  className?: string;
}

/**
 * Osmat Signature Brand Mark featuring Osma (mascot derived from Osmanthus / Greek *osme* "fragrance").
 * - `badge` / `mark`: borderless squircle Osma portrait icon (HiDPI 128px / 192px assets).
 * - `mono`: 1.75px monochrome geometric Osmanthus line mark for single-color iconography.
 * Author: Tanner
 */
export function BrandLogo({ size = 34, variant = 'badge', className }: BrandLogoProps) {
  if (variant === 'mono') {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        <path d="M10.4 10.4 C7.4 9.8 5.2 7.6 5.6 5.6 C7.6 5.2 9.8 7.4 10.4 10.4 Z" />
        <path d="M13.6 10.4 C14.2 7.4 16.4 5.2 18.4 5.6 C18.8 7.6 16.6 9.8 13.6 10.4 Z" />
        <path d="M13.6 13.6 C16.6 14.2 18.8 16.4 18.4 18.4 C16.4 18.8 14.2 16.6 13.6 13.6 Z" />
        <path d="M10.4 13.6 C9.8 16.6 7.6 18.8 5.6 18.4 C5.2 16.4 7.4 14.2 10.4 13.6 Z" />
        <path d="M3.5 12 H20.5" />
        <path d="M12 3.5 V19.2 C12 20.1 12.6 20.6 13.6 20.6 H14.5" />
        <circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none" />
      </svg>
    );
  }

  const iconSrc = publicAssetUrl(size >= 40 ? 'icons/osma-icon-192.png' : 'icons/osma-icon-128.png');
  const radius = Math.max(6, Math.round(size * 0.24));

  return (
    <img
      src={iconSrc}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
      className={className ? `osma-brand-icon ${className}` : 'osma-brand-icon'}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        display: 'block',
        flexShrink: 0,
        objectFit: 'cover',
        boxShadow:
          variant === 'badge' || size >= 36
            ? '0 4px 14px rgba(10, 14, 24, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.16)'
            : '0 2px 6px rgba(10, 14, 24, 0.22)',
      }}
    />
  );
}
