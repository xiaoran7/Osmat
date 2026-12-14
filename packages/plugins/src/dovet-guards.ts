/**
 * Osmat v2.5.2 — Dovet Protocol Normalizers & Dual Outbound Guardrails (`dovet-guards.ts`).
 * - Hard Security Fence (unbypassable): blocks `.env`, keys, keystores, `auth.json`, `.ssh`, `.git`, `data/config.json`.
 * - Final-Artifact Sidecar Guard (opt-in bypass via `allowSidecar`): blocks `SHA256SUMS`, `.sha256`, `.map`, `.pdb`, `.log`, etc.
 * Author: Tanner
 */
import type {
  DovetChannelAccent,
  DovetChannelKind,
  DovetChannelRecord,
  DovetMessageItem,
  DovetMessageMeta,
  OsmatPluginManifest,
} from '@osmat/protocol';

export const DOVET_DEFAULT_SERVER_URL = '';
export const DOVET_DEFAULT_ROOM = 'osmat';
export const DOVET_DEFAULT_SENDER = 'osmat';
export const DOVET_DEFAULT_SENDER_NAME = 'Osma';
export const DOVET_CHUNK_BYTES = 2 * 1024 * 1024;
export const DOVET_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const DOVET_CACHE_UUID_RE = /^[0-9a-f]{32}$/i;

const ROOM_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const SENDER_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const VALID_KINDS = new Set<DovetChannelKind>(['device_pair', 'agent', 'meeting', 'custom']);
const VALID_ACCENTS = new Set<DovetChannelAccent>(['blue', 'osmanthus', 'emerald', 'violet', 'amber']);

const SENSITIVE_BASENAMES: readonly RegExp[] = [
  /^(?:\.env|.+\.env)(?:\..+)?$/i,
  /^\.dev\.vars(?:\..+)?$/i,
  /^auth\.json$/i,
  /^credentials(?:\..+)?\.json$/i,
  /^secrets?(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk)(?:\.pub)?$/i,
  /^(?:local|keystore)\.properties$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|kubeconfig)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate)$/i,
];

const SENSITIVE_SEGMENTS = new Set([
  '.git', '.ssh', '.osmat-data', 'node_modules',
  '.aws', '.kube', '.gnupg', '.docker', '.codex', '.claude', '.gemini',
]);

const SIDECAR_NOISE_PATTERNS: readonly RegExp[] = [
  /^sha(?:1|256|512)sums?(?:\.[a-z0-9]+)?$/i,
  /^checksums?(?:\.[a-z0-9]+)?$/i,
  /\.(?:sha1|sha256|sha512|md5|sig|asc|idsig|map|pdb|d|tsbuildinfo|log|tmp|bak|swp)$/i,
  /^output-metadata\.json$/i,
  /^(?:desktop\.ini|thumbs\.db|\.ds_store)$/i,
];

export const DOVET_BUILTIN_CHANNELS: readonly DovetChannelRecord[] = Object.freeze([
  {
    room: '',
    title: '设备互传',
    kind: 'device_pair',
    subtitle: '手机与电脑实时互传',
    accent: 'blue',
    pinned: true,
    builtin: true,
  },
  {
    room: 'osmat',
    title: 'Osmat',
    kind: 'agent',
    subtitle: 'Osma 产物交付与素材投喂',
    accent: 'osmanthus',
    pinned: true,
    builtin: true,
  },
]);

export class DovetRelayError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly detail?: string;
  public readonly causeCode?: string;

  constructor(code: string, message: string, status = 400, detail?: string, causeCode?: string) {
    super(message);
    this.name = 'DovetRelayError';
    this.code = code;
    this.status = status;
    this.detail = detail;
    if (causeCode) this.causeCode = causeCode;
  }
}

function isAllowedPlaintextDovetHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.ts.net') || host.endsWith('.local')) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = [octets[0]!, octets[1]!];
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export function normalizeDovetServerUrl(raw?: string | null): string {
  const cleaned = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new DovetRelayError('DOVET_INVALID_URL', 'Dovet 服务地址格式无效。', 400);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new DovetRelayError('DOVET_INVALID_SCHEME', 'Dovet 服务地址仅支持 http:// 或 https://。', 400);
  }
  if (parsed.username || parsed.password) {
    throw new DovetRelayError('DOVET_CREDENTIALS_IN_URL', '禁止在 Dovet URL 中内嵌账号密码。', 400);
  }
  const hostLower = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostLower.startsWith('169.254.') || hostLower === 'metadata.google.internal') {
    throw new DovetRelayError('DOVET_METADATA_BLOCKED', '禁止将 Dovet 地址指向云实例元数据网段。', 400);
  }
  if (parsed.protocol === 'http:' && !isAllowedPlaintextDovetHost(hostLower)) {
    throw new DovetRelayError(
      'DOVET_HTTPS_REQUIRED',
      '公网 Dovet 服务必须使用 https://（仅本机回环、局域网或 Tailnet 允许明文 http://）。',
      400,
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function normalizeDovetRoom(raw?: string | null, fallback = DOVET_DEFAULT_ROOM): string {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim();
  if (s === '' || s === '_default' || s === 'default') return '';
  if (!ROOM_RE.test(s)) {
    throw new DovetRelayError(
      'DOVET_INVALID_ROOM',
      `房间标识 "${s}" 不合法：仅支持 1-48 位字母、数字、点、下划线或短横线。`,
      400,
    );
  }
  return s.toLowerCase();
}

export function normalizeDovetSender(raw?: string | null, fallback = DOVET_DEFAULT_SENDER): string {
  const s = String(raw ?? '').trim();
  return s && SENDER_RE.test(s) ? s.toLowerCase() : fallback;
}

export function sanitizeDovetFileName(raw?: string | null, fallback = 'artifact.bin'): string {
  const leaf = String(raw ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  const safeReserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..+)?$/i.test(cleaned)
    ? `_${cleaned}`
    : cleaned;
  const codePoints = Array.from(safeReserved);
  const sliced = (codePoints.length > 160 ? codePoints.slice(0, 160).join('') : safeReserved)
    .trim()
    .replace(/[. ]+$/, '');
  return sliced && sliced !== '.' && sliced !== '..' ? sliced : fallback;
}

export function decodeDovetHtml(raw?: string | null): string {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function canonicalizeFenceSegment(seg: string): string {
  // Strip Windows NTFS Alternate Data Stream suffixes (`:$DATA`, `:stream`) and trailing dots/spaces.
  const withoutDrive = /^[a-zA-Z]:$/.test(seg) ? seg : (seg.split(':')[0] ?? seg);
  return withoutDrive.trim().replace(/[. ]+$/, '');
}

export function checkDovetSecurityFence(filePath: string): string | null {
  const raw = String(filePath ?? '');
  const norm = raw.replace(/\\/g, '/');
  const rawParts = norm.split('/').filter(Boolean);
  if (rawParts.length === 0) return null;
  // Block NTFS ADS manipulation on non-drive path segments (e.g. `auth.json::$DATA`)
  for (let i = 0; i < rawParts.length; i += 1) {
    const p = rawParts[i]!;
    if (i === 0 && /^[a-zA-Z]:$/.test(p)) continue;
    if (p.includes(':')) {
      return `安全围栏已拦截包含非法备用数据流标识符 (":") 的路径 "${p}"。`;
    }
    if (/~\d+(?:\.|$)/.test(p)) {
      return `安全围栏已拦截疑似 Windows 8.3 短文件名路径 "${p}"。`;
    }
  }
  const parts = rawParts.map(canonicalizeFenceSegment).filter(Boolean);
  const base = parts[parts.length - 1] ?? '';
  for (const seg of parts.slice(0, -1)) {
    if (SENSITIVE_SEGMENTS.has(seg.toLowerCase())) {
      return `安全围栏已拦截受保护目录 "${seg}" 内的文件外发。`;
    }
  }
  if (SENSITIVE_SEGMENTS.has(base.toLowerCase()) || SENSITIVE_BASENAMES.some((re) => re.test(base))) {
    return `安全围栏已拦截敏感凭据或密钥文件 "${base}" 外发。`;
  }
  if (base.toLowerCase() === 'config.json' && parts.some((p) => p.toLowerCase() === 'data')) {
    return '安全围栏已拦截 data/config.json 配置文件外发。';
  }
  return null;
}

export function checkDovetSidecarNoise(fileName: string): string | null {
  const base = String(fileName ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  if (SIDECAR_NOISE_PATTERNS.some((re) => re.test(base))) {
    return `已拦截配套/中间杂项文件 "${base}"：默认只交付用户最终可直接使用或安装的成品（如 .apk / .docx / .pdf / 成图）；若用户明确索要，请显式启用 allowSidecar。`;
  }
  return null;
}

export function normalizeDovetChannel(raw: unknown): DovetChannelRecord {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const room = typeof rec.room === 'string' ? rec.room.trim().toLowerCase() : '';
  const builtin = DOVET_BUILTIN_CHANNELS.find((c) => c.room === room);
  const kindRaw = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
  const accentRaw = typeof rec.accent === 'string' ? rec.accent.trim().toLowerCase() : '';
  return {
    room,
    title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : (builtin?.title ?? (room || '设备互传')),
    kind: VALID_KINDS.has(kindRaw as DovetChannelKind) ? (kindRaw as DovetChannelKind) : (builtin?.kind ?? 'custom'),
    subtitle: typeof rec.subtitle === 'string' ? rec.subtitle.trim() : (builtin?.subtitle ?? ''),
    accent: VALID_ACCENTS.has(accentRaw as DovetChannelAccent) ? (accentRaw as DovetChannelAccent) : (builtin?.accent ?? 'violet'),
    pinned: typeof rec.pinned === 'boolean' ? rec.pinned : (builtin?.pinned ?? false),
    builtin: Boolean(builtin || rec.builtin),
    ...(typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? { updatedAt: rec.updatedAt } : {}),
  };
}

export function normalizeDovetMessage(raw: unknown): DovetMessageItem {
  const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const type = rec.type === 'file' ? 'file' : 'text';
  const id = typeof rec.id === 'number' && Number.isFinite(rec.id) ? rec.id : Number(rec.id) || 0;
  const room = typeof rec.room === 'string' ? rec.room.trim().toLowerCase() : '';
  const sender = typeof rec.sender === 'string' && rec.sender.trim() ? rec.sender.trim().toLowerCase() : 'unknown';
  const senderName = typeof rec.senderName === 'string' && rec.senderName.trim() ? rec.senderName.trim() : undefined;
  const time = typeof rec.time === 'number' && Number.isFinite(rec.time) ? rec.time : Math.floor(Date.now() / 1000);
  const meta =
    rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta)
      ? (rec.meta as DovetMessageMeta)
      : undefined;

  if (type === 'file') {
    return {
      id,
      type: 'file',
      room,
      sender,
      ...(senderName ? { senderName } : {}),
      time,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `file-${id}.bin`,
      size: typeof rec.size === 'number' && Number.isFinite(rec.size) ? rec.size : Number(rec.size) || 0,
      ...(typeof rec.cache === 'string' && rec.cache.trim() ? { cache: rec.cache.trim() } : {}),
      ...(typeof rec.expire === 'number' && Number.isFinite(rec.expire) ? { expire: rec.expire } : {}),
      ...(typeof rec.thumbnail === 'string' && rec.thumbnail.trim() ? { thumbnail: rec.thumbnail.trim() } : {}),
      ...(meta ? { meta } : {}),
    };
  }

  const rawText = typeof rec.text === 'string'
    ? rec.text
    : typeof rec.content === 'string'
      ? decodeDovetHtml(rec.content)
      : '';
  return {
    id,
    type: 'text',
    room,
    sender,
    ...(senderName ? { senderName } : {}),
    time,
    text: rawText,
    ...(meta ? { meta } : {}),
  };
}

export function createDovetPluginManifest(enabled = false, endpoint = DOVET_DEFAULT_SERVER_URL): OsmatPluginManifest {
  return {
    id: 'dovet',
    name: 'Dovet 跨端互传与对象互联',
    version: '2.1.0',
    category: 'artifact-bridge',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    endpoint,
    description: 'Cross-device & multi-agent delivery bus (Relay v2.1 client with hard security fence and sidecar artifact guard).',
    capabilities: [
      'cross-device-delivery',
      'multi-room-inbox',
      'workspace-file-pull',
      'sidecar-artifact-guard',
      'security-fence',
    ],
    redlineNote: 'Never restarts or mutates standalone Dovet desktop/mobile apps or relay server; enforces unbypassable credential fence.',
  };
}
