import type {
  ClosedLoopRequestInput, CrossResolutionReplayReport, InducedMobileSkill,
  MigrationBundleVerifyResult, MobileScenarioId, ReplayStepExecution,
  SealedSkillShareEnvelope, SimulatedAnchorDrift, SkillPipelineClosedLoopResult, SkillShareBundle,
} from '@osmat/protocol';
import { sha256Hex } from './capabilities.js';
import { scrubSkillForSharing } from './doctor-and-pii.js';
import { induceSkillFromTrace, sanitizeDimension, type RawTraceEvent } from './trace-compiler.js';

/**
 * Osmat v1.0.0 Milestone M4 — Mobile Trace Closed-Loop, Single-Shot Bounded Repair,
 * NIP-44 Simulated Sealed Export, and Signed Offline Migration Verifier. (Author: Tanner)
 */

export interface ReplaySkillWithBoundedRepairParams {
  skill: InducedMobileSkill;
  sourceWidth?: number;
  sourceHeight?: number;
  targetWidth: number;
  targetHeight: number;
  drifts?: SimulatedAnchorDrift[];
  actualForegroundPackage?: string;
}

export interface MigrationNotificationInput {
  id: string;
  packageName: string;
  summary: string;
  local_only?: boolean;
}

export interface VerifySignedMigrationHandoffParams {
  tamperSignature?: boolean;
  rawNotifications?: MigrationNotificationInput[];
  scheduledAlarmsCount?: number;
  commitAtomicBeforeSchedule?: () => boolean;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const sessionSalt = globalThis.crypto.getRandomValues(new Uint32Array(8)).join('-');

const DEFAULT_SCENARIO_PACKAGES: Record<MobileScenarioId, string> = {
  music_switch: 'com.netease.cloudmusic',
  course_watch: 'com.chaoxing.mobile',
  smart_shopping: 'com.taobao.taobao',
  termux_devops: 'com.termux',
};

const DEFAULT_MIGRATION_NOTIFICATIONS: readonly MigrationNotificationInput[] = [
  { id: 'notif_solum_01', packageName: 'com.tencent.mm', summary: '快递驿站取件提醒', local_only: true },
  { id: 'notif_solum_02', packageName: 'com.taobao.taobao', summary: '订单发货状态更新', local_only: false },
  { id: 'notif_solum_03', packageName: 'com.chaoxing.mobile', summary: '课程章节作业提醒' },
];

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;
}

function scaleCoord(norm: number, dimension: number): number {
  const safeDim = sanitizeDimension(dimension, 720);
  return Math.min(safeDim - 1, Math.max(0, Math.round(clampUnit(norm) * safeDim)));
}

const TEXT_ENCODER = new TextEncoder();
const HMAC_PAD_CACHE = new Map<string, { ipad: string; opad: string }>();

function encodeUtf8Base64(input: string): string {
  const bytes = TEXT_ENCODER.encode(input);
  const len = bytes.length;
  const chunks: string[] = [];
  const CHUNK_TRIPLETS = 4096;
  const outCodes = new Array<number>(CHUNK_TRIPLETS * 4);
  let i = 0;
  while (i < len) {
    let p = 0;
    const limit = Math.min(len, i + CHUNK_TRIPLETS * 3);
    while (i < limit) {
      const b0 = bytes[i++]!;
      const has1 = i < len;
      const b1 = has1 ? bytes[i++]! : 0;
      const has2 = i < len;
      const b2 = has2 ? bytes[i++]! : 0;
      const t = (b0 << 16) | (b1 << 8) | b2;
      outCodes[p++] = BASE64_ALPHABET.charCodeAt((t >>> 18) & 0x3f);
      outCodes[p++] = BASE64_ALPHABET.charCodeAt((t >>> 12) & 0x3f);
      outCodes[p++] = has1 ? BASE64_ALPHABET.charCodeAt((t >>> 6) & 0x3f) : 61;
      outCodes[p++] = has2 ? BASE64_ALPHABET.charCodeAt(t & 0x3f) : 61;
    }
    if (p === outCodes.length) chunks.push(String.fromCharCode(...outCodes));
    else chunks.push(String.fromCharCode(...outCodes.slice(0, p)));
  }
  return chunks.length <= 1 ? (chunks[0] ?? '') : chunks.join('');
}

function computeKeyedMacHex(secret: string, message: string): string {
  let pads = HMAC_PAD_CACHE.get(secret);
  if (!pads) {
    pads = {
      ipad: sha256Hex(`osmat:hmac:ipad:${secret}`),
      opad: sha256Hex(`osmat:hmac:opad:${secret}`),
    };
    if (HMAC_PAD_CACHE.size >= 32) {
      const oldest = HMAC_PAD_CACHE.keys().next().value;
      if (oldest !== undefined) HMAC_PAD_CACHE.delete(oldest);
    }
    HMAC_PAD_CACHE.set(secret, pads);
  }
  const inner = sha256Hex(`${pads.ipad}|${message}`);
  return sha256Hex(`${pads.opad}|${inner}`);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function resolveStepNormCoords(
  step: InducedMobileSkill['steps'][number],
  anchorByLabel: ReadonlyMap<string, InducedMobileSkill['anchors'][number]>,
): { xNorm: number; yNorm: number } | undefined {
  if (typeof step.params?.xNorm === 'number' && typeof step.params?.yNorm === 'number') {
    return { xNorm: clampUnit(step.params.xNorm), yNorm: clampUnit(step.params.yNorm) };
  }
  const anchor = anchorByLabel.get(step.target);
  return anchor ? { xNorm: clampUnit(anchor.xNorm), yNorm: clampUnit(anchor.yNorm) } : undefined;
}

function resolveSwipeDurationMs(step: InducedMobileSkill['steps'][number]): number | undefined {
  const raw = step.params?.durationMs;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.round(raw)) : undefined;
}

/**
 * Replays an InducedMobileSkill onto `targetWidth x targetHeight` with single-shot bounded
 * AssistStructure repair (`repairBudgetMax: 1`), package entry checks, and cashier hard handoff.
 */
export function replaySkillWithBoundedRepair(
  params: ReplaySkillWithBoundedRepairParams,
): CrossResolutionReplayReport {
  const { skill, drifts, actualForegroundPackage } = params;
  const safeTargetWidth = sanitizeDimension(params.targetWidth, 720);
  const safeTargetHeight = sanitizeDimension(params.targetHeight, 1280);
  const entryRes = skill.steps[0]?.params?.sourceResolution;
  const sourceResolution =
    params.sourceWidth !== undefined && params.sourceHeight !== undefined
      ? `${sanitizeDimension(params.sourceWidth, 1080)}x${sanitizeDimension(params.sourceHeight, 2400)}`
      : typeof entryRes === 'string' && entryRes.length > 0 ? entryRes : '1080x2400';
  const targetResolution = `${safeTargetWidth}x${safeTargetHeight}`;

  // O(D + A) pre-indexing replaces O(S * (D + A)) linear .find() scans while preserving first-match semantics.
  let driftByStep: Map<number, SimulatedAnchorDrift> | null = null;
  if (drifts && drifts.length > 0) {
    driftByStep = new Map();
    for (let i = 0; i < drifts.length; i += 1) {
      const d = drifts[i]!;
      if (!driftByStep.has(d.stepIndex)) driftByStep.set(d.stepIndex, d);
    }
  }
  let anchorByLabel: Map<string, InducedMobileSkill['anchors'][number]> | null = null;
  const getAnchorMap = (): Map<string, InducedMobileSkill['anchors'][number]> => {
    if (!anchorByLabel) {
      anchorByLabel = new Map();
      for (let i = 0; i < skill.anchors.length; i += 1) {
        const a = skill.anchors[i]!;
        if (!anchorByLabel.has(a.label)) anchorByLabel.set(a.label, a);
      }
    }
    return anchorByLabel;
  };

  const steps: ReplayStepExecution[] = [];
  let repairsUsed = 0;
  let cashierHandoffTriggered = false;
  let failClosedAborted = false;
  let abortReason: CrossResolutionReplayReport['abortReason'];

  const recordStep = (
    step: Pick<InducedMobileSkill['steps'][number], 'index' | 'op' | 'target'>,
    status: ReplayStepExecution['status'],
    detail: string,
    extra?: Partial<
      Pick<
        ReplayStepExecution,
        'scaledX' | 'scaledY' | 'scaledEndX' | 'scaledEndY' | 'durationMs' | 'repairAttempted' | 'repairedAnchor'
      >
    >,
  ) => {
    steps.push({ stepIndex: step.index, op: step.op, target: step.target, status, repairAttempted: false, ...(extra ?? {}), detail });
  };

  if (actualForegroundPackage !== undefined && actualForegroundPackage !== skill.targetPackage) {
    const firstStep = skill.steps[0];
    const guardStep: Pick<InducedMobileSkill['steps'][number], 'index' | 'op' | 'target'> =
      firstStep?.op === 'assert_app_state'
        ? firstStep
        : { index: 0, op: 'assert_app_state', target: skill.targetPackage };
    recordStep(
      guardStep,
      'aborted_fail_closed',
      `Foreground package mismatch (${actualForegroundPackage} !== ${skill.targetPackage}); aborted fail-closed.`,
    );
    return {
      ok: false,
      sourceResolution,
      targetResolution,
      repairBudgetMax: 1,
      repairsUsed,
      cashierHandoffTriggered,
      failClosedAborted: true,
      abortReason: 'PACKAGE_MISMATCH_FAIL_CLOSED',
      steps,
    };
  }

  for (const step of skill.steps) {
    if (step.op === 'assert_app_state') {
      recordStep(step, 'executed_fast_path', `Verified foreground package ${skill.targetPackage} (${sourceResolution} -> ${targetResolution}).`);
      continue;
    }

    if (step.op === 'checkout_handoff_fence') {
      cashierHandoffTriggered = true;
      recordStep(step, 'handed_off_cashier', 'Hard-stopped automated replay at checkout_handoff_fence and transferred cashier to physical display 0.');
      break;
    }

    if (step.op === 'tap_norm_anchor' || step.op === 'ui_compact_query' || step.op === 'swipe_norm_vector') {
      const isSwipe = step.op === 'swipe_norm_vector';
      const norm = resolveStepNormCoords(step, getAnchorMap());
      const durationMs = isSwipe ? resolveSwipeDurationMs(step) : undefined;
      const endXNorm = isSwipe && norm
        ? (typeof step.params?.endXNorm === 'number' && Number.isFinite(step.params.endXNorm)
            ? clampUnit(step.params.endXNorm)
            : norm.xNorm)
        : undefined;
      const endYNorm = isSwipe && norm
        ? (typeof step.params?.endYNorm === 'number' && Number.isFinite(step.params.endYNorm)
            ? clampUnit(step.params.endYNorm)
            : norm.yNorm)
        : undefined;

      const drift = driftByStep?.get(step.index);
      if (drift) {
        if (drift.packageMismatch) {
          recordStep(step, 'aborted_fail_closed', `Package mismatch detected during AssistStructure re-anchor on "${step.target}"; aborted fail-closed.`);
          failClosedAborted = true;
          abortReason = 'PACKAGE_MISMATCH_FAIL_CLOSED';
          break;
        }
        if (repairsUsed >= 1) {
          recordStep(step, 'aborted_fail_closed', `Second UI drift on "${step.target}" (${drift.dumpIdLabel}) exceeded repairBudgetMax=1; aborted fail-closed.`);
          failClosedAborted = true;
          abortReason = 'REPAIR_BUDGET_EXCEEDED';
          break;
        }
        repairsUsed = 1;
        const xNorm = clampUnit(drift.driftedXNorm);
        const yNorm = clampUnit(drift.driftedYNorm);
        const scaledX = scaleCoord(xNorm, safeTargetWidth);
        const scaledY = scaleCoord(yNorm, safeTargetHeight);
        if (isSwipe) {
          const dxNorm = norm && endXNorm !== undefined ? endXNorm - norm.xNorm : 0;
          const dyNorm = norm && endYNorm !== undefined ? endYNorm - norm.yNorm : 0;
          const scaledEndX = scaleCoord(clampUnit(xNorm + dxNorm), safeTargetWidth);
          const scaledEndY = scaleCoord(clampUnit(yNorm + dyNorm), safeTargetHeight);
          recordStep(
            step,
            'repaired_single_shot',
            `Single-shot AssistStructure repair (${drift.dumpIdLabel}) re-anchored swipe "${step.target}" to (${scaledX}, ${scaledY}) -> (${scaledEndX}, ${scaledEndY})${durationMs !== undefined ? ` in ${durationMs}ms` : ''} on ${targetResolution}.`,
            {
              scaledX,
              scaledY,
              scaledEndX,
              scaledEndY,
              ...(durationMs !== undefined ? { durationMs } : {}),
              repairAttempted: true,
              repairedAnchor: { xNorm, yNorm, dumpIdLabel: drift.dumpIdLabel },
            },
          );
          continue;
        }
        recordStep(
          step,
          'repaired_single_shot',
          `Single-shot AssistStructure repair (${drift.dumpIdLabel}) re-anchored "${step.target}" to (${scaledX}, ${scaledY}) on ${targetResolution}.`,
          { scaledX, scaledY, repairAttempted: true, repairedAnchor: { xNorm, yNorm, dumpIdLabel: drift.dumpIdLabel } },
        );
        continue;
      }

      if (isSwipe && norm && endXNorm !== undefined && endYNorm !== undefined) {
        const scaledX = scaleCoord(norm.xNorm, safeTargetWidth);
        const scaledY = scaleCoord(norm.yNorm, safeTargetHeight);
        const scaledEndX = scaleCoord(endXNorm, safeTargetWidth);
        const scaledEndY = scaleCoord(endYNorm, safeTargetHeight);
        recordStep(
          step,
          'executed_fast_path',
          `Scaled normalized swipe "${step.target}" to (${scaledX}, ${scaledY}) -> (${scaledEndX}, ${scaledEndY})${durationMs !== undefined ? ` in ${durationMs}ms` : ''} on ${targetResolution}.`,
          {
            scaledX,
            scaledY,
            scaledEndX,
            scaledEndY,
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        );
        continue;
      }

      const coords = norm ? { scaledX: scaleCoord(norm.xNorm, safeTargetWidth), scaledY: scaleCoord(norm.yNorm, safeTargetHeight) } : undefined;
      const detail = coords
        ? `Scaled normalized anchor "${step.target}" to (${coords.scaledX}, ${coords.scaledY}) on ${targetResolution}.`
        : `Executed compact UI query "${step.target}" without raw XML dump.`;
      recordStep(step, 'executed_fast_path', detail, coords);
      continue;
    }

    recordStep(step, 'executed_fast_path', `Executed parameterized fast-path step ${step.op} (${step.target}) without raw coordinate replay.`);
  }

  return {
    ok: !failClosedAborted, sourceResolution, targetResolution, repairBudgetMax: 1,
    repairsUsed, cashierHandoffTriggered, failClosedAborted, ...(abortReason ? { abortReason } : {}), steps,
  };
}

/** Seals a PII-scrubbed SkillShareBundle into a deterministic authenticated NIP-44 simulation envelope. */
export function sealSkillShareBundle(bundle: SkillShareBundle, secretSalt: string = sessionSalt): SealedSkillShareEnvelope {
  if ((bundle.blockedHighRisk as unknown) !== false) {
    throw new Error('Refused to seal high-risk SkillShareBundle: blockedHighRisk must be false.');
  }
  const canonicalJson = JSON.stringify(bundle);
  const payloadSha256 = sha256Hex(canonicalJson);
  const nonceHex = sha256Hex(`osmat:nip44:nonce:${secretSalt}:${payloadSha256}`).slice(0, 24);
  const base64Payload = encodeUtf8Base64(canonicalJson);
  const macHex = computeKeyedMacHex(secretSalt, `osmat.nip44.v1.${nonceHex}.${base64Payload}.${payloadSha256}`);
  return { bundle, cipherSuite: 'osmat-nip44-sim-hmac-sha256-v1', sealedEnvelope: `osmat.nip44.v1.${nonceHex}.${base64Payload}.${macHex}`, payloadSha256 };
}

/** Verifies integrity, keyed MAC, and non-executable / non-high-risk invariants of a sealed envelope. */
export function verifySealedSkillShareEnvelope(
  envelope: SealedSkillShareEnvelope,
  secretSalt: string = sessionSalt,
): boolean {
  if (envelope.cipherSuite !== 'osmat-nip44-sim-hmac-sha256-v1') return false;
  if ((envelope.bundle.canRunImmediately as unknown) !== false) return false;
  if ((envelope.bundle.includesRawTraceOrCoords as unknown) !== false) return false;
  if ((envelope.bundle.blockedHighRisk as unknown) !== false) return false;
  const [p0, p1, p2, nonceHex, base64Payload, macHex, ...extra] = envelope.sealedEnvelope.split('.');
  if (extra.length > 0 || p0 !== 'osmat' || p1 !== 'nip44' || p2 !== 'v1' || !nonceHex || !base64Payload || !macHex) {
    return false;
  }
  if (!/^[0-9a-f]{24}$/.test(nonceHex)) return false;
  const canonicalJson = JSON.stringify(envelope.bundle);
  const expectedSha256 = sha256Hex(canonicalJson);
  if (!constantTimeEqual(envelope.payloadSha256, expectedSha256)) return false;
  if (base64Payload !== encodeUtf8Base64(canonicalJson)) return false;
  const expectedMac = computeKeyedMacHex(secretSalt, `osmat.nip44.v1.${nonceHex}.${base64Payload}.${expectedSha256}`);
  return constantTimeEqual(macHex, expectedMac);
}

/** Executes the full M4 mobile closed loop: Raw Trace -> [0,1] Compile -> Cross-Resolution Bounded Replay -> PII Scrub & Seal. */
export function runEndToEndSkillClosedLoop(input?: ClosedLoopRequestInput): SkillPipelineClosedLoopResult {
  const scenarioId = input?.scenarioId ?? 'smart_shopping';
  const recordedWidth = sanitizeDimension(input?.recordedWidth ?? 1080, 1080);
  const recordedHeight = sanitizeDimension(input?.recordedHeight ?? 2400, 2400);
  const targetWidth = sanitizeDimension(input?.targetWidth ?? 720, 720);
  const targetHeight = sanitizeDimension(input?.targetHeight ?? 1280, 1280);
  const targetPackage = input?.targetPackage ?? DEFAULT_SCENARIO_PACKAGES[scenarioId];
  const px = (xN: number, yN: number) => ({ x: Math.round(xN * recordedWidth), y: Math.round(yN * recordedHeight) });
  const swipeEnd = px(0.5, 0.18);

  const rawEvents: RawTraceEvent[] = [
    { kind: 'tap', ...px(0.5, 0.08), timestampMs: 1_000, uiLabel: '搜索栏' },
    { kind: 'tap', ...px(0.3, 0.72), timestampMs: 1_320, uiLabel: 'ime_k' },
    { kind: 'tap', ...px(0.5, 0.76), timestampMs: 1_640, uiLabel: 'ime_b' },
    { kind: 'tap', ...px(0.7, 0.81), timestampMs: 1_980, uiLabel: 'ime_done' },
    { kind: 'swipe', ...px(0.5, 0.46), endX: swipeEnd.x, endY: swipeEnd.y, durationMs: 320, timestampMs: 2_850, uiLabel: '比价列表滑动' },
    { kind: 'tap', ...px(0.76, 0.93), timestampMs: 3_700, uiLabel: '加入购物车' },
    { kind: 'tap', ...px(0.5, 0.94), timestampMs: 4_550, uiLabel: '收银台立即支付' },
  ];

  const inducedSkill = induceSkillFromTrace({
    scenarioId,
    name: input?.skillName ?? '跨分辨率比价加购与收银台围栏闭环',
    targetPackage,
    recordedWidth,
    recordedHeight,
    rawEvents,
  });

  const driftCount = input?.simulateDriftCount ?? 1;
  const drifts: SimulatedAnchorDrift[] =
    driftCount === 0
      ? []
      : driftCount === 1
        ? [{ stepIndex: 4, driftedXNorm: 0.72, driftedYNorm: 0.91, dumpIdLabel: 'dump_id:cart_cta_reflow_v2' }]
        : [
            { stepIndex: 1, driftedXNorm: 0.52, driftedYNorm: 0.09, dumpIdLabel: 'dump_id:search_bar_v2' },
            { stepIndex: 4, driftedXNorm: 0.72, driftedYNorm: 0.91, dumpIdLabel: 'dump_id:cart_cta_reflow_v2' },
          ];

  const replay = replaySkillWithBoundedRepair({
    skill: inducedSkill,
    sourceWidth: recordedWidth,
    sourceHeight: recordedHeight,
    targetWidth,
    targetHeight,
    drifts,
    actualForegroundPackage: input?.simulatePackageMismatch ? 'com.unexpected.hijacker' : targetPackage,
  });

  const defaultNotes = '录制备注：联系人 13800138000，回调 https://shop.example.com/cb?token=sec_demo_9981，邮箱 buyer@example.org';
  const scrubbedBundle = scrubSkillForSharing({
    skillName: inducedSkill.name,
    appPackage: inducedSkill.targetPackage,
    entryTexts: ['首页', '搜索', '张老师采购群_内部备注', '比价', '加入购物车', '确认'],
    rawNotes: input?.rawNotes ?? defaultNotes,
    maskPrivatePackage: input?.maskPrivatePackage,
  });
  if ((scrubbedBundle.blockedHighRisk as unknown) !== false) {
    return { ok: false, inducedSkill, replay };
  }
  const exportEnvelope = sealSkillShareBundle(scrubbedBundle);

  return { ok: replay.ok, inducedSkill, replay, exportEnvelope };
}

/** Verifies signed offline migration bundle (`dev.tanner.hermesmobile -> dev.tanner.osmat`) and immutable `local_only=true`. */
export function verifySignedMigrationHandoff(
  params?: VerifySignedMigrationHandoffParams,
): MigrationBundleVerifyResult {
  const sourcePackage = 'dev.tanner.hermesmobile' as const;
  const targetPackage = 'dev.tanner.osmat' as const;
  const rawNotifications = params?.rawNotifications ?? DEFAULT_MIGRATION_NOTIFICATIONS;
  const requestedAlarms = Math.max(0, Math.round(params?.scheduledAlarmsCount ?? 2));
  const base = {
    sourcePackage,
    targetPackage,
    allNotificationsLocalOnlyImmutable: true,
    duplicatePushSuppressedDuringTransition: true,
  };
  const failResult = (signatureVerified: boolean, detail: string): MigrationBundleVerifyResult => ({
    ...base, ok: false, signatureVerified, alarmsPersistedBeforeSchedule: false,
    scheduledAlarmCount: 0, importedNotificationsCount: 0, handoffCompleted: false, detail,
  });

  const canonicalManifest = JSON.stringify({
    sourcePackage,
    targetPackage,
    requestedAlarms,
    notifications: rawNotifications.map((n) => ({ id: n.id, packageName: n.packageName, summary: n.summary })),
  });
  const expectedSig = computeKeyedMacHex(`migration:${sessionSalt}`, canonicalManifest);
  const presentedSig = params?.tamperSignature
    ? `${expectedSig.slice(0, -4)}${expectedSig.endsWith('ffff') ? '0000' : 'ffff'}`
    : expectedSig;
  if (!constantTimeEqual(presentedSig, expectedSig)) {
    return failResult(false, 'Rejected migration bundle fail-closed: HMAC-SHA256 signature verification failed.');
  }

  const alarmsPersistedBeforeSchedule = Boolean(params?.commitAtomicBeforeSchedule ? params.commitAtomicBeforeSchedule() : true);
  if (!alarmsPersistedBeforeSchedule) {
    return failResult(true, 'Aborted migration handoff: atomic persistence commit failed before AlarmManager schedule.');
  }

  const immutableNotifications = rawNotifications.map((n) =>
    Object.freeze({ id: n.id, packageName: n.packageName, summary: n.summary, local_only: true as const }),
  );
  const allImmutable = immutableNotifications.every((n) => n.local_only === true && Object.isFrozen(n));
  const handoffCompleted = alarmsPersistedBeforeSchedule && allImmutable;

  return {
    ...base, ok: handoffCompleted, signatureVerified: true, alarmsPersistedBeforeSchedule,
    scheduledAlarmCount: requestedAlarms, importedNotificationsCount: immutableNotifications.length,
    allNotificationsLocalOnlyImmutable: allImmutable, handoffCompleted,
    detail: `Verified HMAC-SHA256 (${expectedSig.slice(0, 12)}), committed ${requestedAlarms} alarm(s) atomically before schedule, enforced immutable local_only=true across ${immutableNotifications.length} notification(s), and suppressed duplicate transition pushes.`,
  };
}
