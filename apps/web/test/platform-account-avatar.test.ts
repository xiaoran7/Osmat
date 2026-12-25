/**
 * Regression tests for client-side avatar validation errors in PlatformAccountPanel
 * (`platform-account-avatar.test.ts`).
 * Author: Tanner
 */
import type { ChangeEvent, ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const gatewayMocks = vi.hoisted(() => ({
  locale: 'zh' as 'zh' | 'en',
  updatePlatformAvatar: vi.fn<(dataUrl: string | null) => Promise<string | undefined>>(async () => undefined),
  fetchPlatformWebSessions: vi.fn(async () => []),
  setAccount: vi.fn(),
  refreshAccount: vi.fn(async () => true),
  signOut: vi.fn(async () => undefined),
  account: {
    user: {
      user_id: 'u_test',
      email: 'user@example.com',
      display_name: 'Test User',
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: 'free' as const, status: 'active' as const },
    entitlements: {
      max_devices: 2,
      max_concurrent_tasks: 2,
      history_days: 30,
      remote_tasks: true,
      team_members: 1,
    },
  },
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const value = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [value, () => undefined] as const;
    },
    useRef<T>(initial: T) {
      return { current: initial };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect() {
      // No-op in synchronous element tree inspection.
    },
    useId() {
      return ':r0:';
    },
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: gatewayMocks.locale }),
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    fetchPlatformWebSessions: gatewayMocks.fetchPlatformWebSessions,
    updatePlatformAvatar: gatewayMocks.updatePlatformAvatar,
    usePlatformGateway: () => ({
      account: gatewayMocks.account,
      setAccount: gatewayMocks.setAccount,
      refreshAccount: gatewayMocks.refreshAccount,
      signOut: gatewayMocks.signOut,
    }),
  };
});

import { PlatformAccountPanel, resizeAvatarToDataUrl } from '../src/components/PlatformAccountPanel';
import { PlatformAccountError, platformAccountErrorMessage } from '../src/lib/platformGateway';
import type { OsmatProductStore } from '../src/types/product';

function makeFile(name: string, type: string, size: number): File {
  return { name, type, size } as unknown as File;
}

function findFileInputOnChange(node: ReactNode): ((e: ChangeEvent<HTMLInputElement>) => void) | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findFileInputOnChange(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<{ type?: string; onChange?: (e: ChangeEvent<HTMLInputElement>) => void; children?: ReactNode }>;
  if (el.type === 'input' && el.props?.type === 'file' && typeof el.props.onChange === 'function') {
    return el.props.onChange;
  }
  if (el.props?.children) {
    return findFileInputOnChange(el.props.children);
  }
  return null;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('Expected promise to reject');
}

describe('resizeAvatarToDataUrl & PlatformAccountPanel avatar validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    gatewayMocks.locale = 'zh';
    gatewayMocks.updatePlatformAvatar.mockClear();
  });

  it('throws PlatformAccountError(400, invalid_avatar) for unsupported MIME types and localizes in zh/en', async () => {
    const err = await captureRejection(resizeAvatarToDataUrl(makeFile('avatar.svg', 'image/svg+xml', 1024)));
    expect(err).toBeInstanceOf(PlatformAccountError);
    expect((err as PlatformAccountError).status).toBe(400);
    expect((err as PlatformAccountError).code).toBe('invalid_avatar');
    expect(platformAccountErrorMessage(err, false)).toBe('头像格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片');
    expect(platformAccountErrorMessage(err, true)).toBe('Unsupported image format. Choose PNG, JPEG, WebP, or GIF.');
  });

  it('throws PlatformAccountError(400, avatar_too_large) for files over 4 MiB and localizes in zh/en', async () => {
    const err = await captureRejection(resizeAvatarToDataUrl(makeFile('huge.png', 'image/png', 4 * 1024 * 1024 + 1)));
    expect(err).toBeInstanceOf(PlatformAccountError);
    expect((err as PlatformAccountError).status).toBe(400);
    expect((err as PlatformAccountError).code).toBe('avatar_too_large');
    expect(platformAccountErrorMessage(err, false)).toBe('头像图片过大，请选择更小的图片');
    expect(platformAccountErrorMessage(err, true)).toBe('Avatar image is too large.');
  });

  it('maps createImageBitmap decode failures for corrupt images to PlatformAccountError(400, invalid_avatar)', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
    }));

    const err = await captureRejection(resizeAvatarToDataUrl(makeFile('corrupt.png', 'image/png', 256)));
    expect(err).toBeInstanceOf(PlatformAccountError);
    expect((err as PlatformAccountError).status).toBe(400);
    expect((err as PlatformAccountError).code).toBe('invalid_avatar');
    expect(platformAccountErrorMessage(err, false)).toBe('头像格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片');
    expect(platformAccountErrorMessage(err, true)).toBe('Unsupported image format. Choose PNG, JPEG, WebP, or GIF.');
  });

  it('throws PlatformAccountError(400, invalid_avatar) and closes bitmap when 2d canvas context is unavailable', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 512, height: 512, close })));
    vi.stubGlobal('document', {
      createElement: vi.fn(() => ({ width: 0, height: 0, getContext: () => null })),
    });

    const err = await captureRejection(resizeAvatarToDataUrl(makeFile('ok.png', 'image/png', 512)));
    expect(err).toBeInstanceOf(PlatformAccountError);
    expect((err as PlatformAccountError).status).toBe(400);
    expect((err as PlatformAccountError).code).toBe('invalid_avatar');
    expect(close).toHaveBeenCalledTimes(1);
    expect(platformAccountErrorMessage(err, false)).toBe('头像格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片');
    expect(platformAccountErrorMessage(err, true)).toBe('Unsupported image format. Choose PNG, JPEG, WebP, or GIF.');
  });

  it('resizes valid avatar images and closes bitmap', async () => {
    const close = vi.fn();
    const drawImage = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 640, height: 320, close })));
    vi.stubGlobal('document', {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage }),
        toDataURL: () => 'data:image/webp;base64,AAAA',
      })),
    });

    const dataUrl = await resizeAvatarToDataUrl(makeFile('photo.webp', 'image/webp', 2048));
    expect(dataUrl).toBe('data:image/webp;base64,AAAA');
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 160, 0, 320, 320, 0, 0, 256, 256);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('surfaces localized validation toasts from PlatformAccountPanel handleAvatarFile in zh and en', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      throw new Error('corrupt image');
    }));

    const cases: Array<{ locale: 'zh' | 'en'; file: File; expectedToast: string }> = [
      {
        locale: 'zh',
        file: makeFile('bad.bmp', 'image/bmp', 128),
        expectedToast: '头像格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片',
      },
      {
        locale: 'en',
        file: makeFile('bad.bmp', 'image/bmp', 128),
        expectedToast: 'Unsupported image format. Choose PNG, JPEG, WebP, or GIF.',
      },
      {
        locale: 'zh',
        file: makeFile('big.jpg', 'image/jpeg', 5 * 1024 * 1024),
        expectedToast: '头像图片过大，请选择更小的图片',
      },
      {
        locale: 'en',
        file: makeFile('big.jpg', 'image/jpeg', 5 * 1024 * 1024),
        expectedToast: 'Avatar image is too large.',
      },
      {
        locale: 'zh',
        file: makeFile('corrupt.png', 'image/png', 512),
        expectedToast: '头像格式无效，请选择 PNG、JPEG、WebP 或 GIF 图片',
      },
      {
        locale: 'en',
        file: makeFile('corrupt.png', 'image/png', 512),
        expectedToast: 'Unsupported image format. Choose PNG, JPEG, WebP, or GIF.',
      },
    ];

    for (const c of cases) {
      gatewayMocks.locale = c.locale;
      const pushToast = vi.fn();
      const store = { pushToast } as unknown as OsmatProductStore;
      const tree = PlatformAccountPanel({ store });
      const onChange = findFileInputOnChange(tree);
      expect(onChange).toBeTypeOf('function');

      const target = { files: [c.file], value: 'C:\\fakepath\\avatar' };
      onChange!({ target } as unknown as ChangeEvent<HTMLInputElement>);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(target.value).toBe('');
      expect(pushToast).toHaveBeenCalledWith(c.expectedToast);
      expect(gatewayMocks.updatePlatformAvatar).not.toHaveBeenCalled();
    }
  });
});
