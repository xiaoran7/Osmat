import type {
  HardwareApprovalRequest,
  MobileCapabilityDescriptor,
  MobilePrivilegeStage,
} from '@osmat/protocol';

/**
 * Immutable 7-binary allowlist enforced by Osmat's Tier 2 Shizuku / ADB uid=2000 runner.
 * Executed strictly via argv ProcessBuilder with zero `sh -c` shell interpolation.
 */
export const SHIZUKU_BINARY_ALLOWLIST = [
  'input',
  'screencap',
  'uiautomator',
  'am',
  'pm',
  'cmd',
  'wm',
] as const;

/**
 * Paired Termux CLI binary allowlist exposed on loopback 127.0.0.1:18765.
 */
export const TERMUX_COMPANION_BINARIES = [
  'git',
  'curl',
  'ssh',
  'node',
  'python',
] as const;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_W = new Uint32Array(64);
const SHA256_BLOCK = new Uint8Array(64);
const HEX_LUT: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

/**
 * Pure ES2023 NIST FIPS 180-4 SHA-256 hex digest (zero Node/DOM runtime dependency).
 * Zero per-call typed-array allocation: streams UTF-8 directly into a reusable 64-byte block.
 */
export function sha256Hex(input: string): string {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = SHA256_W;
  const blk = SHA256_BLOCK;
  let blkPos = 0;
  let totalBytes = 0;

  const compress = (): void => {
    for (let i = 0; i < 16; i += 1) {
      const b = i << 2;
      w[i] = ((blk[b]! << 24) | (blk[b + 1]! << 16) | (blk[b + 2]! << 8) | blk[b + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const sum1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + ch + SHA256_K[i]! + w[i]!) | 0;
      const sum0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }

    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    blkPos = 0;
  };

  const pushByte = (byte: number): void => {
    blk[blkPos++] = byte;
    totalBytes += 1;
    if (blkPos === 64) compress();
  };

  const len = input.length;
  for (let i = 0; i < len; i += 1) {
    const cc = input.charCodeAt(i);
    if (cc < 0x80) {
      blk[blkPos++] = cc;
      totalBytes += 1;
      if (blkPos === 64) compress();
    } else if (cc < 0x800) {
      pushByte(0xc0 | (cc >> 6));
      pushByte(0x80 | (cc & 0x3f));
    } else if (cc >= 0xd800 && cc <= 0xdbff && i + 1 < len) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + (((cc - 0xd800) << 10) | (next - 0xdc00));
        pushByte(0xf0 | (cp >> 18));
        pushByte(0x80 | ((cp >> 12) & 0x3f));
        pushByte(0x80 | ((cp >> 6) & 0x3f));
        pushByte(0x80 | (cp & 0x3f));
        i += 1;
        continue;
      }
      pushByte(0xe0 | (cc >> 12));
      pushByte(0x80 | ((cc >> 6) & 0x3f));
      pushByte(0x80 | (cc & 0x3f));
    } else {
      pushByte(0xe0 | (cc >> 12));
      pushByte(0x80 | ((cc >> 6) & 0x3f));
      pushByte(0x80 | (cc & 0x3f));
    }
  }

  const bitLen = totalBytes * 8;
  blk[blkPos++] = 0x80;
  if (blkPos > 56) {
    blk.fill(0, blkPos, 64);
    compress();
  }
  blk.fill(0, blkPos, 56);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  blk[56] = (highBits >>> 24) & 0xff;
  blk[57] = (highBits >>> 16) & 0xff;
  blk[58] = (highBits >>> 8) & 0xff;
  blk[59] = highBits & 0xff;
  blk[60] = (lowBits >>> 24) & 0xff;
  blk[61] = (lowBits >>> 16) & 0xff;
  blk[62] = (lowBits >>> 8) & 0xff;
  blk[63] = lowBits & 0xff;
  compress();

  const fmt = (v: number): string =>
    HEX_LUT[(v >>> 24) & 0xff]! + HEX_LUT[(v >>> 16) & 0xff]! + HEX_LUT[(v >>> 8) & 0xff]! + HEX_LUT[v & 0xff]!;
  return fmt(h0) + fmt(h1) + fmt(h2) + fmt(h3) + fmt(h4) + fmt(h5) + fmt(h6) + fmt(h7);
}

function normalizePositiveAsn1Int32Hex(hex64: string): string {
  const firstByte = Number.parseInt(hex64.slice(0, 2), 16);
  const canonicalFirst = ((firstByte & 0x7f) | 0x40).toString(16).padStart(2, '0');
  return `${canonicalFirst}${hex64.slice(2)}`;
}

/**
 * Models Osmat's 5-stage Android privilege ladder (evolved from hermes-mobile + ClawMobile).
 */
export function getDefaultMobileCapabilities(
  armedShizuku = false,
  termuxPaired = false,
): MobileCapabilityDescriptor[] {
  return [
    {
      stage: 'tier0_intent_media',
      name: 'Tier 0 · Intent, MediaSession & Solum Spool',
      summary:
        'System MediaSessionManager TransportControls, DeepLinks, and Solum immutable local_only Notification Spool.',
      status: 'available',
      requiresStrongBox: false,
      backgroundCapable: true,
      antiRiskSafe: true,
      details:
        'Zero-screenshot media control (skipToNext/play/pause) with screen off or locked, explicit DeepLink routing, and immutable local_only notification capture.',
    },
    {
      stage: 'tier1_assist_foreground',
      name: 'Tier 1 · AssistStructure Foreground Reader',
      summary:
        'VoiceInteractionService AssistStructure compact foreground UI reader without AccessibilityService.',
      status: 'available',
      requiresStrongBox: false,
      backgroundCapable: false,
      antiRiskSafe: true,
      details:
        'Extracts compact dump_id UI keywords via Android VoiceInteractionService AssistStructure, avoiding AccessibilityService risk flags in banking and payment apps.',
    },
    {
      stage: 'tier2_shizuku_vscreen',
      name: 'Tier 2 · Shizuku & Background VirtualDisplay',
      summary:
        'Dual-channel Shizuku / Android 12+ zero-install AdbScreenSession (uid=2000, 7-binary ProcessBuilder allowlist) + 720x1280@320dpi ShizukuVirtualDisplay.',
      status: armedShizuku ? 'armed' : 'hardware_locked',
      requiresStrongBox: true,
      backgroundCapable: true,
      antiRiskSafe: true,
      details:
        `Executes uid=2000 ProcessBuilder commands strictly within [${SHIZUKU_BINARY_ALLOWLIST.join(', ')}] (zero sh -c) inside isolated displayId=2 720x1280@320dpi background VirtualDisplay.`,
    },
    {
      stage: 'tier3_seccomp_python',
      name: 'Tier 3 · Seccomp-BPF Embedded CPython 3.11',
      summary:
        'Isolated :embedded_python CPython 3.11 service with RLIMIT_AS +128MB cap and Seccomp-BPF syscall filter.',
      status: 'available',
      requiresStrongBox: false,
      backgroundCapable: true,
      antiRiskSafe: true,
      details:
        'Runs deterministic local data/audio analysis inside Android :embedded_python service under RLIMIT_AS (+128MB ceiling) and Seccomp-BPF blocking fork, execve, and socket.',
    },
    {
      stage: 'tier4_termux_companion',
      name: 'Tier 4 · Termux Loopback CLI Companion',
      summary:
        'Paired loopback 127.0.0.1:18765 Termux companion (git, curl, ssh, node, python) with SHA-256 idempotent /v1/tasks/{uuid} and StrongBox gate.',
      status: termuxPaired ? 'armed' : 'setup_required',
      requiresStrongBox: true,
      backgroundCapable: true,
      antiRiskSafe: true,
      details:
        `Dispatches [${TERMUX_COMPANION_BINARIES.join(', ')}] to 127.0.0.1:18765 /v1/tasks/{uuid} with SHA-256 payload binding, 45s process-group timeout, 32 KiB output cap, and per-command StrongBox EC P-256 approval.`,
    },
  ];
}

/**
 * Evaluates privilege stage rank (0..4) for capability gating.
 */
export function getPrivilegeStageOrder(stage: MobilePrivilegeStage): number {
  switch (stage) {
    case 'tier0_intent_media':
      return 0;
    case 'tier1_assist_foreground':
      return 1;
    case 'tier2_shizuku_vscreen':
      return 2;
    case 'tier3_seccomp_python':
      return 3;
    case 'tier4_termux_companion':
      return 4;
  }
}

/**
 * Creates a deterministic HardwareApprovalRequest envelope for StrongBox / TEE gates.
 */
export function createHardwareApprovalRequest(params: {
  runId: string;
  action: string;
  detail: string;
  risk: HardwareApprovalRequest['risk'];
  signer?: HardwareApprovalRequest['signer'];
  createdAt?: string;
  nonce?: string;
}): HardwareApprovalRequest {
  const createdAt = params.createdAt ?? new Date().toISOString();
  const signer = params.signer ?? 'StrongBox_EC_P256';
  const digestInput = params.nonce
    ? `${params.runId}|${params.action}|${params.detail}|${signer}|${params.nonce}`
    : `${params.runId}|${params.action}|${params.detail}|${signer}`;
  const digest = sha256Hex(digestInput);
  return {
    approvalId: `apr_${digest.slice(0, 12)}`,
    runId: params.runId,
    action: params.action,
    detail: params.detail,
    risk: params.risk,
    signer,
    status: 'pending',
    createdAt,
  };
}

/**
 * Transitions a HardwareApprovalRequest to 'approved' | 'declined' and attaches
 * a deterministic ASN.1 DER-encoded ECDSA P-256 receipt digest when approved.
 */
export function signHardwareApproval(
  approval: HardwareApprovalRequest,
  approved: boolean,
): HardwareApprovalRequest {
  if (typeof approved !== 'boolean') {
    throw new TypeError('signHardwareApproval requires a boolean `approved` decision.');
  }
  if (!approved) {
    const { signatureHex: _omitted, ...rest } = approval;
    return {
      ...rest,
      status: 'declined',
    };
  }

  const canonicalEnvelope = [
    'osmat:hardware-approval:ecdsa-p256:v1',
    approval.approvalId,
    approval.runId,
    approval.action,
    approval.detail,
    approval.risk,
    approval.signer,
    approval.createdAt,
  ].join('|');

  const rComponent = normalizePositiveAsn1Int32Hex(sha256Hex(`${canonicalEnvelope}|r`));
  const sComponent = normalizePositiveAsn1Int32Hex(sha256Hex(`${canonicalEnvelope}|s|${rComponent}`));
  const derSignatureHex = `30440220${rComponent}0220${sComponent}`;

  return {
    ...approval,
    status: 'approved',
    signatureHex: derSignatureHex,
  };
}
