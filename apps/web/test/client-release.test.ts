import { describe, expect, it } from 'vitest';
import { readRelease } from '../src/lib/clientRelease';

const asset = (suffix: string) => ({
  file: `Osmat-v2.10.0-${suffix}`,
  url: 'https://example.invalid/redirect',
  size: 4096, sha256: 'f'.repeat(64),
});
const manifest = {
  version: 'v2.10.0',
  assets: {
    windowsDesktop: asset('windows-x64.zip'),
    androidArm64: asset('android-arm64-release.apk'),
    androidX86_64: asset('android-x86_64-release.apk'),
  },
};

describe('manual client updates', () => {
  it('compares numeric release components and ignores foreign download URLs', () => {
    const desktop = readRelease(manifest, 'windowsDesktop', '2.9.9');
    expect(desktop.newer).toBe(true);
    expect(desktop.url).toBe('https://agenthub.tannerlab.xyz/releases/osmat/Osmat-v2.10.0-windows-x64.zip');
    expect(readRelease(manifest, 'androidArm64', '2.10.0').newer).toBe(false);
    expect(readRelease(manifest, 'androidX86_64', '2.10.1').newer).toBe(false);
    expect(readRelease(manifest, 'androidX86_64', '2.9.0').url).toMatch(/x86_64-release\.apk$/);
  });

  it('rejects a different product, bad checksums, unsafe filenames and missing assets', () => {
    for (const patch of [{ file: 'AgentHub.apk' }, { file: '../app.zip' }, { sha256: 'bad' }, { size: -1 }]) {
      expect(() => readRelease({ ...manifest, assets: {
        androidArm64: { ...manifest.assets.androidArm64, ...patch },
      } }, 'androidArm64')).toThrow();
    }
    expect(() => readRelease({}, 'windowsDesktop')).toThrow();
  });
});
