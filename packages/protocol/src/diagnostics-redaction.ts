/**
 * Osmat Shared Diagnostic Secret Redactor (`diagnostics-redaction.ts`):
 * - Canonical zero-dependency secret-redaction pipeline shared across server and web diagnostics
 * - Uses only standard RegExp and string APIs (no `node:*` or DOM imports)
 *
 * Author: Tanner
 */
import { REDACTED_SECRET_PLACEHOLDER } from './config-backup.js';

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;
const BASIC_AUTH_URL_RE = /((?:https?|wss?):\/\/)(?!\[REDACTED\]@)([^\s/:@]+:[^@\s/]+)@/gi;
const QUERY_SECRET_RE =
  /([?&#](?:osmat_token|loopback_token|access_token|refresh_token|id_token|client_secret|api_key|apikey|token|key|secret|password|passwd|auth|authorization|session|code|sig|signature)=)(?!\[REDACTED\])([^&#\s"'<>]+)/gi;
const AUTH_SCHEME_RE = /\b((?:Bearer|Basic)\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi;
const COOKIE_HEADER_RE =
  /(\b(?:set[-_])?cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:[ \t]*(?=\r?\n|$))|(?:null|true|false|undefined)[ \t]*(?=[,}\]\r\n]|$)|["'\\])([^\s\r\n][^\r\n]*)/gi;
const SECRET_KEY_PATTERN =
  '(?:[A-Za-z0-9_-]{0,32}(?:api[-_]?key|apikey|token|secret|password|passwd|passphrase|private[-_]?key)|(?:proxy[-_])?authorization|(?:set[-_])?cookie|pwd)';
const DOUBLE_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*")(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])((?:\\\\.|[^"\\\\\\r\\n])+)(")`,
  'gi',
);
const SINGLE_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b["']?\\s*[:=]\\s*')(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])((?:\\\\.|[^'\\\\\\r\\n])+)(')`,
  'gi',
);
const ESCAPED_QUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b\\\\"\\s*[:=]\\s*\\\\")(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+\\[REDACTED\\])([^"'\\\\\\r\\n]+)(\\\\")`,
  'gi',
);
const UNQUOTED_SECRET_KV_RE = new RegExp(
  `(\\b${SECRET_KEY_PATTERN}\\b[ \\t]*[:=][ \\t]*)(?!\\[REDACTED\\]|(?:Bearer|Basic)\\s+|(?:null|true|false|undefined)\\b|["'\\\\])([^\\s"',;}\\]\\)&]{4,})`,
  'gi',
);
const KNOWN_TOKEN_RE =
  /\b(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}|sk_live_[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]+|tok_[A-Za-z0-9_-]{6,})(?!\w)/g;

/**
 * Redacts private keys, URL credentials, query secrets, auth headers, Cookie/Set-Cookie headers,
 * quoted/unquoted secret key-value pairs, and known token formats from diagnostic text.
 */
export function redactDiagnosticSecrets(text: string): string {
  if (!text) return '';
  return text
    .replace(PEM_PRIVATE_KEY_RE, REDACTED_SECRET_PLACEHOLDER)
    .replace(BASIC_AUTH_URL_RE, `$1${REDACTED_SECRET_PLACEHOLDER}@`)
    .replace(QUERY_SECRET_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(AUTH_SCHEME_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(COOKIE_HEADER_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(ESCAPED_QUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}$3`)
    .replace(DOUBLE_QUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}$3`)
    .replace(SINGLE_QUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}$3`)
    .replace(UNQUOTED_SECRET_KV_RE, `$1${REDACTED_SECRET_PLACEHOLDER}`)
    .replace(KNOWN_TOKEN_RE, REDACTED_SECRET_PLACEHOLDER);
}
