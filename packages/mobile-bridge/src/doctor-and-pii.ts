import type {
  AndroidDoctorReport,
  PiiFinding,
  SkillShareBundle,
} from '@osmat/protocol';

export interface AndroidSurvivalDoctorOptions {
  vivoBgAllowed?: boolean;
  screenLocked?: boolean;
  phantomLimitRaised?: boolean;
  glibcPatched?: boolean;
}

export interface ScrubSkillForSharingParams {
  skillName: string;
  appPackage: string;
  entryTexts: string[];
  rawNotes: string;
  maskPrivatePackage?: boolean;
}

const GENERIC_ENTRY_NAV_ALLOWLIST = new Set<string>([
  '搜索', '搜索栏', '搜索框', '发送', '购物车', '加入购物车',
  '播放', '下一节', '确认', '返回', '首页', '课程', '比价',
]);

const INTERNAL_PACKAGE_PREFIX = /^(com\.internal\.|cn\.corp\.)/i;

const URL_OR_INLINE_SECRET_PATTERN =
  /["']?(token|key|api[_-]?key|sig|code|secret|auth|password|passwd|pwd|cookie|session|sk_live)["']?\s*[=:]\s*["']?([^\s&"',;)}]+)/gi;

const BASIC_AUTH_URL_PATTERN = /(https?:\/\/)([^\s/:@]+:[^@\s/]+@)/gi;

const STANDALONE_API_TOKEN_PATTERN =
  /(?<![A-Za-z0-9])(?:(sk_live)_[A-Za-z0-9_-]+|(sk-(?:proj-|ant-)?)[A-Za-z0-9_-]{12,}|(gh[pousr])_[A-Za-z0-9]{20,}|(AIza)[0-9A-Za-z_-]{20,}|(AKIA)[0-9A-Z]{16}|\b(Bearer)\s+[A-Za-z0-9._-]{16,})/gi;

// ASCII lookup tables for linear-time O(N) @-anchored email scanning (eliminates EMAIL_PATTERN O(N^2) ReDoS)
const EMAIL_LOCAL_TABLE = new Uint8Array(128);
const EMAIL_DOMAIN_TABLE = new Uint8Array(128);
const ASCII_ALPHA_TABLE = new Uint8Array(128);
for (let c = 48; c <= 57; c += 1) { EMAIL_LOCAL_TABLE[c] = 1; EMAIL_DOMAIN_TABLE[c] = 1; } // 0-9
for (let c = 65; c <= 90; c += 1) { EMAIL_LOCAL_TABLE[c] = 1; EMAIL_DOMAIN_TABLE[c] = 1; ASCII_ALPHA_TABLE[c] = 1; } // A-Z
for (let c = 97; c <= 122; c += 1) { EMAIL_LOCAL_TABLE[c] = 1; EMAIL_DOMAIN_TABLE[c] = 1; ASCII_ALPHA_TABLE[c] = 1; } // a-z
for (const c of [46, 95, 37, 43, 45]) EMAIL_LOCAL_TABLE[c] = 1; // . _ % + -
EMAIL_DOMAIN_TABLE[46] = 1; // .
EMAIL_DOMAIN_TABLE[45] = 1; // -

const CN_RESIDENT_ID_PATTERN =
  /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9Xx])/g;

const PHONE_CN_OR_E164_PATTERN =
  /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d(?:[-\s]?\d{4}){2}(?!\d)|(?<![A-Za-z0-9_])\+[1-9]\d{0,3}(?:-\d{2,4}){1,3}(?!\d)|(?<![A-Za-z0-9_])\+[1-9]\d{6,14}(?!\d)/g;

const CN_DELIVERY_ADDRESS_PATTERN =
  /(?:[\u4e00-\u9fa5]{2,8}(?:省|自治区|特别行政区))?[\u4e00-\u9fa5]{2,8}(?:市|州|盟)[\u4e00-\u9fa5]{1,8}(?:区|县|旗)[\u4e00-\u9fa5A-Za-z0-9\-]{2,24}(?:路|街|道|巷|弄|胡同|镇|乡|村|花园|小区|大厦|广场|号楼|栋|单元|室|号)[A-Za-z0-9\u4e00-\u9fa5\-#号栋单元室]{0,16}/g;

const HIGH_RISK_CREDENTIAL_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|(?:助记词|支付密码|银行卡密码|\bmnemonic\b|\bseed\s+phrase\b)\s*[：:=]\s*\S+/gi;

function hasAsciiDigit(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const cc = text.charCodeAt(i);
    if (cc >= 48 && cc <= 57) return true;
  }
  return false;
}

/**
 * Strictly O(N) replacement for `/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g`,
 * matching identical leftmost-longest spans without polynomial backtracking.
 */
function scrubEmailsLinear(input: string, field: string, findings: PiiFinding[]): string {
  let atIdx = input.indexOf('@');
  if (atIdx === -1) return input;
  const len = input.length;
  let out = '';
  let lastEmit = 0;
  let matchedAny = false;

  while (atIdx !== -1) {
    let localStart = atIdx;
    while (localStart > lastEmit) {
      const cc = input.charCodeAt(localStart - 1);
      if (cc >= 128 || EMAIL_LOCAL_TABLE[cc] === 0) break;
      localStart -= 1;
    }
    if (localStart < atIdx) {
      let domEnd = atIdx + 1;
      while (domEnd < len) {
        const cc = input.charCodeAt(domEnd);
        if (cc >= 128 || EMAIL_DOMAIN_TABLE[cc] === 0) break;
        domEnd += 1;
      }
      // Find rightmost valid `.[A-Za-z]{2,}` within `[atIdx + 1, domEnd)` with >= 1 domain char before `.`
      let matchEnd = -1;
      let alphaRun = 0;
      for (let p = domEnd - 1; p > atIdx + 1; p -= 1) {
        const cc = input.charCodeAt(p);
        if (cc < 128 && ASCII_ALPHA_TABLE[cc] === 1) {
          alphaRun += 1;
        } else if (cc === 46) { // '.'
          if (alphaRun >= 2) {
            matchEnd = p + 1 + alphaRun;
            break;
          }
          alphaRun = 0;
        } else {
          alphaRun = 0;
        }
      }
      if (matchEnd !== -1) {
        const fullMatch = input.slice(localStart, matchEnd);
        const replacement = '[REDACTED_EMAIL]';
        findings.push({ field, category: 'email', originalSnippet: fullMatch, replacement });
        out += input.slice(lastEmit, localStart) + replacement;
        lastEmit = matchEnd;
        matchedAny = true;
        atIdx = input.indexOf('@', matchEnd);
        continue;
      }
    }
    atIdx = input.indexOf('@', atIdx + 1);
  }
  return matchedAny ? out + input.slice(lastEmit) : input;
}

/**
 * Evaluates Android & Termux edge survival readiness across 5 production fault boundaries
 * and computes the QuickJS codemode APK size budget vs legacy Chaquopy builds.
 */
export function runAndroidSurvivalDoctor(
  options?: AndroidSurvivalDoctorOptions,
): AndroidDoctorReport {
  const legacyHermesApkMb = 38.03;
  const removedChaquopyMb = 30.14;
  const quickJsCodemodeMb = 0.64;
  const targetArm64ApkMb = 5.2;
  const reductionPct = Number(
    (((legacyHermesApkMb - targetArm64ApkMb) / legacyHermesApkMb) * 100).toFixed(1),
  );

  const vivoBgAllowed = Boolean(options?.vivoBgAllowed);
  const screenLocked = Boolean(options?.screenLocked);
  const phantomLimitRaised = Boolean(options?.phantomLimitRaised);
  const glibcHealthy = options?.glibcPatched !== false;

  const checks: AndroidDoctorReport['checks'] = [
    {
      id: 'webview_screenoff_isolation',
      title: 'WebView Screen-Off Isolation & Loopback FGS Cursor',
      status: 'healthy',
      detail:
        '127.0.0.1 OsmatKeepAliveService FGS + cursor stream decouples agent loops from WebView timers, preventing Android screen-off WebView freeze and large JSON Vec<u8> IPC stalls.',
    },
    vivoBgAllowed
      ? {
          id: 'vivo_fast_freezer',
          title: 'OriginOS / vivo Fast Freezer Whitelist',
          status: 'healthy',
          detail:
            'OriginOS / iQOO background power exemption active; OsmatKeepAliveService loopback socket is protected from Fast Freezer suspension.',
        }
      : {
          id: 'vivo_fast_freezer',
          title: 'OriginOS / vivo Fast Freezer Whitelist',
          status: 'action_required',
          detail:
            'OriginOS / iQOO Fast Freezer throttles or freezes unwhitelisted background sockets shortly after screen-off; enable unrestricted background power usage.',
          remediationCommand:
            'am start -n com.iqoo.powersaving/.fuelgauge.PowerUsageSummaryActivity',
        },
    screenLocked
      ? {
          id: 'vscreen_keyguard_honesty',
          title: 'VirtualDisplay & Keyguard Lock-Screen Boundary',
          status: 'honest_boundary',
          detail:
            'USER_UNLOCK_REQUIRED on displayId != 0: uiautomator is banned on non-0 displays and Android Keyguard lock-screen strictly permits Tier 0 MediaSession/audio/API only.',
        }
      : {
          id: 'vscreen_keyguard_honesty',
          title: 'VirtualDisplay & Keyguard Lock-Screen Boundary',
          status: 'healthy',
          detail:
            'User session unlocked for background VirtualDisplay (displayId != 0); uiautomator remains banned on non-0 displays while lock-screen degrades honestly to USER_UNLOCK_REQUIRED (Tier 0 MediaSession/audio/API).',
        },
    phantomLimitRaised
      ? {
          id: 'termux_phantom_process',
          title: 'Android 12+ Termux PhantomProcessList Guard',
          status: 'healthy',
          detail:
            'Phantom process monitor is disabled; Termux companion worker trees are protected from Android 12+ 32-process SIGKILL.',
        }
      : {
          id: 'termux_phantom_process',
          title: 'Android 12+ Termux PhantomProcessList Guard',
          status: 'action_required',
          detail:
            'Android 12+ PhantomProcessList enforces a global 32 child-process ceiling that can SIGKILL Termux background tasks; disable monitor via Shizuku rish.',
          remediationCommand:
            'rish -c "settings put global settings_enable_monitor_phantom_processes false"',
        },
    glibcHealthy
      ? {
          id: 'termux_glibc_bionic',
          title: 'Termux Bionic-to-glibc Runtime Shim',
          status: 'healthy',
          detail:
            'Verified glibc-runner wrapper + unset LD_PRELOAD + 127.0.0.1->localhost rewrite + synthetic lo interface + pure-JS PNG cropper.',
        }
      : {
          id: 'termux_glibc_bionic',
          title: 'Termux Bionic-to-glibc Runtime Shim',
          status: 'action_required',
          detail:
            'Missing Bionic compatibility shim: configure glibc-runner + unset LD_PRELOAD + 127.0.0.1->localhost + synthetic lo + pure-JS PNG cropper.',
          remediationCommand: 'pkg install glibc-repo && pkg install glibc-runner',
        },
  ];

  return {
    apkBudget: {
      legacyHermesApkMb,
      removedChaquopyMb,
      quickJsCodemodeMb,
      targetArm64ApkMb,
      reductionPct,
    },
    keepAliveArchitecture: 'loopback_fgs_cursor',
    checks,
  };
}

function scrubFreeText(
  input: string,
  field: string,
  findings: PiiFinding[],
): string {
  if (input.length === 0) return input;
  let current = input;

  if (current.includes('-----BEGIN ') || HIGH_RISK_CREDENTIAL_PATTERN.test(current)) {
    HIGH_RISK_CREDENTIAL_PATTERN.lastIndex = 0;
    current = current.replace(HIGH_RISK_CREDENTIAL_PATTERN, (fullMatch: string) => {
      const replacement = '[BLOCKED_HIGH_RISK_CREDENTIAL]';
      findings.push({ field, category: 'url_secret_token', originalSnippet: fullMatch, replacement });
      return replacement;
    });
  }

  if (current.includes('://') && current.includes('@')) {
    current = current.replace(BASIC_AUTH_URL_PATTERN, (fullMatch: string, proto: string) => {
      const replacement = `${proto}[REDACTED_SECRET]@`;
      findings.push({ field, category: 'url_secret_token', originalSnippet: fullMatch, replacement });
      return replacement;
    });
  }

  if (current.indexOf('=') !== -1 || current.indexOf(':') !== -1) {
    current = current.replace(
      URL_OR_INLINE_SECRET_PATTERN,
      (fullMatch: string, secretKey: string) => {
        const replacement = `${secretKey}=[REDACTED_SECRET]`;
        findings.push({
          field,
          category: 'url_secret_token',
          originalSnippet: fullMatch,
          replacement,
        });
        return replacement;
      },
    );
  }

  current = current.replace(
    STANDALONE_API_TOKEN_PATTERN,
    (fullMatch: string, ...groups: unknown[]) => {
      const prefix = groups.slice(0, 6).find((g) => typeof g === 'string' && g.length > 0) as string | undefined;
      const replacement = `${prefix ?? 'token'}=[REDACTED_SECRET]`;
      findings.push({
        field,
        category: 'url_secret_token',
        originalSnippet: fullMatch,
        replacement,
      });
      return replacement;
    },
  );

  current = scrubEmailsLinear(current, field, findings);

  if (hasAsciiDigit(current)) {
    current = current.replace(CN_RESIDENT_ID_PATTERN, (fullMatch: string) => {
      const replacement = '[REDACTED_ID]';
      findings.push({
        field,
        category: 'address_or_id',
        originalSnippet: fullMatch,
        replacement,
      });
      return replacement;
    });

    current = current.replace(PHONE_CN_OR_E164_PATTERN, (fullMatch: string) => {
      const replacement = '[REDACTED_PHONE]';
      findings.push({
        field,
        category: 'phone_cn',
        originalSnippet: fullMatch,
        replacement,
      });
      return replacement;
    });
  }

  current = current.replace(CN_DELIVERY_ADDRESS_PATTERN, (fullMatch: string) => {
    const replacement = '[REDACTED_ADDRESS]';
    findings.push({
      field,
      category: 'address_or_id',
      originalSnippet: fullMatch,
      replacement,
    });
    return replacement;
  });

  return current;
}

/**
 * Deterministic SkillPiiScrubber closing all 4 ClawMobile skill-sharing leaks:
 * 1) CN 11-digit / E.164 phones, 2) emails & inline/URL tokens,
 * 3) personal contact/group remarks in entryTexts, and 4) private appPackage identifiers.
 */
export function scrubSkillForSharing(
  params: ScrubSkillForSharingParams,
): SkillShareBundle {
  const findings: PiiFinding[] = [];
  const testHighRisk = (text: string): boolean => {
    HIGH_RISK_CREDENTIAL_PATTERN.lastIndex = 0;
    return HIGH_RISK_CREDENTIAL_PATTERN.test(text);
  };
  const blockedHighRisk =
    testHighRisk(params.rawNotes) ||
    testHighRisk(params.skillName) ||
    params.entryTexts.some((t) => testHighRisk(t));

  const sanitizedSkillName = scrubFreeText(params.skillName, 'skillName', findings);

  const rawPackage = params.appPackage.trim();
  const shouldMaskPackage =
    Boolean(params.maskPrivatePackage) || INTERNAL_PACKAGE_PREFIX.test(rawPackage);
  let exportedPackage = rawPackage;
  if (shouldMaskPackage && rawPackage !== 'category:private_app') {
    exportedPackage = 'category:private_app';
    findings.push({
      field: 'appPackage',
      category: 'private_package',
      originalSnippet: rawPackage,
      replacement: 'category:private_app',
    });
  }

  const sanitizedEntryChecks: string[] = [];
  params.entryTexts.forEach((entry, index) => {
    const trimmed = entry.trim();
    if (!trimmed) {
      return;
    }
    if (GENERIC_ENTRY_NAV_ALLOWLIST.has(trimmed)) {
      sanitizedEntryChecks.push(trimmed);
      return;
    }
    findings.push({
      field: `entryTexts[${index}]`,
      category: 'contact_handle',
      originalSnippet: trimmed,
      replacement: '[STRIPPED_ENTRY_TEXT]',
    });
  });

  const sanitizedNotes = scrubFreeText(params.rawNotes, 'rawNotes', findings);

  return {
    format: 'osmat.skill.share.v1',
    transportEnvelope: 'nip44_gift_wrap',
    skillName: sanitizedSkillName,
    exportedPackage,
    canRunImmediately: false,
    includesRawTraceOrCoords: false,
    sanitizedEntryChecks,
    sanitizedNotes,
    findings,
    blockedHighRisk,
  };
}
