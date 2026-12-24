/**
 * Osmat Android Edge Build & APK Inspection Contracts:
 * `apps/android-edge` (`dev.tanner.osmat`, unrestricted APK size to support embedded
 * custom-prefix Termux bootstrap on `targetSdk = 28`, `127.0.0.1` loopback service,
 * StrongBox EC P-256 hardware signature verification, Shizuku & Cashier Hard Fence).
 */

export interface ApkZipBreakdown {
  variant: 'arm64-v8a' | 'x86_64';
  fileName: string;
  sizeBytes: number;
  sizeMb: number;
  sha256: string;
  dexCount: number;
  dexCompressedBytes: number;
  webAssetCount: number;
  nativeSoEntries: string[];
  hasChaquopyPayload: boolean;
  hasEmbeddedTermuxBootstrap: boolean;
}

export interface ConnectedAdbDeviceInfo {
  serial: string;
  state: string;
  model?: string;
  androidRelease?: string;
  hermesMobileInstalled?: boolean;
  osmatInstalled?: boolean;
}

export interface AndroidEdgeBuildReport {
  ok: boolean;
  applicationId: 'dev.tanner.osmat';
  coexistsWithPackage: 'dev.tanner.hermesmobile';
  versionCode: number;
  versionName: string;
  built: boolean;
  budgetLimitMb: number | null;
  legacyHermesApkMb: 38.03;
  arm64Apk?: ApkZipBreakdown;
  x86_64Apk?: ApkZipBreakdown;
  under6MbBudget: boolean;
  zeroChaquopyVerified: boolean;
  embeddedTermuxBundled: boolean;
  purifiedModules: string[];
  connectedDevices: ConnectedAdbDeviceInfo[];
  sampledAt?: string;
}
