import { publicAssetUrl } from '../lib/platformGateway';

export interface BrandLogoProps {
  size?: number;
  variant?: 'badge' | 'mark';
  className?: string;
}

export function BrandLogo({ size = 34, variant = 'badge', className }: BrandLogoProps) {
  const iconSrc = publicAssetUrl('icons/osma-icon-128.png');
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
