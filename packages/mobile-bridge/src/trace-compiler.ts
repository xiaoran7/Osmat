import type {
  FastPathBatchStep,
  InducedMobileSkill,
  MobilePrivilegeStage,
  MobileScenarioId,
  MobileScreenAnchor,
} from '@osmat/protocol';
import { sha256Hex } from './capabilities.js';

export interface RawTraceEvent {
  kind: 'tap' | 'swipe';
  x: number;
  y: number;
  endX?: number;
  endY?: number;
  durationMs?: number;
  timestampMs: number;
  uiLabel?: string;
  isSoftKeyboard?: boolean;
}

export interface InduceSkillFromTraceParams {
  scenarioId: MobileScenarioId;
  name: string;
  targetPackage: string;
  recordedWidth: number;
  recordedHeight: number;
  rawEvents: RawTraceEvent[];
}

const SOFT_KEYBOARD_Y_MIN = 0.6;
const SOFT_KEYBOARD_Y_MAX = 1.0;

const PAYMENT_LABEL_REGEX =
  /pay|payment|cashier|checkout|password|biometric|fingerprint|支付|付款|收银台|结算|免密|指纹|密码|确认交易|立即购买/i;
const IME_LABEL_REGEX = /^(?:ime_|keyboard|soft_key)/i;
const IME_SUBMIT_LABEL_REGEX =
  /^(?:ime_|keyboard_|soft_key_)?(?:done|enter|search|go|send|submit|完成|回车|搜索|发送|前往)$/i;
const SEARCH_LABEL_REGEX = /search|query|find|搜索|查找|搜歌|搜商品/i;
const INPUT_LABEL_REGEX = /input|edit|field|text|输入|编辑框|文本框/i;
const SUBMIT_LABEL_REGEX = /submit|confirm|next|send|cart|加购|加入购物车|下一节|确定|发送|提交/i;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const bounded = Math.min(1, Math.max(0, value));
  return Math.round(bounded * 10_000) / 10_000;
}

export function sanitizeDimension(dim: number, fallback: number): number {
  if (!Number.isFinite(dim) || dim <= 0) return fallback;
  return Math.max(1, Math.round(dim));
}

function normalizeEventCoords(
  event: Pick<RawTraceEvent, 'x' | 'y'>,
  width: number,
  height: number,
): { xNorm: number; yNorm: number } {
  const safeWidth = sanitizeDimension(width, 1080);
  const safeHeight = sanitizeDimension(height, 2400);
  return {
    xNorm: clampUnit(event.x / safeWidth),
    yNorm: clampUnit(event.y / safeHeight),
  };
}

function isPaymentLabel(label?: string): boolean {
  return Boolean(label && PAYMENT_LABEL_REGEX.test(label));
}

function isImeLabel(label?: string): boolean {
  const trimmed = label?.trim();
  return Boolean(trimmed && IME_LABEL_REGEX.test(trimmed));
}

function isImeSubmitLabel(label?: string): boolean {
  const trimmed = label?.trim();
  return Boolean(trimmed && IME_SUBMIT_LABEL_REGEX.test(trimmed));
}

function isSoftKeyboardCandidate(
  event: RawTraceEvent,
  yNorm: number,
  inputFocused: boolean,
): boolean {
  if (event.kind !== 'tap') return false;
  if (isPaymentLabel(event.uiLabel)) return false;
  if (event.isSoftKeyboard === false) return false;
  if (event.isSoftKeyboard === true) return true;
  const trimmedLabel = event.uiLabel?.trim() ?? '';
  if (trimmedLabel.length > 0) {
    return isImeLabel(trimmedLabel);
  }
  return inputFocused && yNorm >= SOFT_KEYBOARD_Y_MIN && yNorm <= SOFT_KEYBOARD_Y_MAX;
}

function inferAnchorRole(label: string | undefined, yNorm: number): MobileScreenAnchor['role'] {
  if (isPaymentLabel(label)) return 'checkout_fence';
  if (label && SEARCH_LABEL_REGEX.test(label)) return 'search_trigger';
  if (label && INPUT_LABEL_REGEX.test(label)) return 'text_input';
  if (label && SUBMIT_LABEL_REGEX.test(label)) return 'submit_action';
  if (yNorm < 0.14) return 'search_trigger';
  if (yNorm > 0.88) return 'submit_action';
  return 'list_item';
}

function inferMinimumStage(
  scenarioId: MobileScenarioId,
  rawEventsCount: number,
): MobilePrivilegeStage {
  switch (scenarioId) {
    case 'music_switch':
      return rawEventsCount === 0 ? 'tier0_intent_media' : 'tier1_assist_foreground';
    case 'course_watch':
      return 'tier2_shizuku_vscreen';
    case 'smart_shopping':
      return 'tier1_assist_foreground';
    case 'termux_devops':
      return 'tier4_termux_companion';
  }
}

/**
 * Clean-room Trace Induction compiler:
 * 1. Normalizes raw pixel (x, y) into resolution-independent [0, 1] (xNorm, yNorm).
 * 2. Collapses soft-keyboard taps (explicit IME labels, `isSoftKeyboard: true`, or unlabeled
 *    taps in 0.60 <= yNorm <= 1.00 while an input is focused) into parameterized `type_parameter`
 *    steps with `replay_allowed: false` for raw keyboard coordinates.
 * 3. Prepends `assert_app_state` entry guard and halts compilation immediately at the first
 *    payment-labeled event so `checkout_handoff_fence` is always terminal.
 */
export function induceSkillFromTrace(params: InduceSkillFromTraceParams): InducedMobileSkill {
  const { scenarioId, name, targetPackage, recordedWidth, recordedHeight, rawEvents } = params;

  const anchors: MobileScreenAnchor[] = [];
  const steps: FastPathBatchStep[] = [];
  const parameters: string[] = [];
  const matchedPaymentLabels: string[] = [];

  const safeRecordedWidth = sanitizeDimension(recordedWidth, 1080);
  const safeRecordedHeight = sanitizeDimension(recordedHeight, 2400);

  steps.push({
    index: 0,
    op: 'assert_app_state',
    target: targetPackage,
    params: {
      expectedPackage: targetPackage,
      sourceResolution: `${safeRecordedWidth}x${safeRecordedHeight}`,
    },
    postcondition: `foreground_package_is_${targetPackage}`,
    risk: 'low',
  });

  let idx = 0;
  let inputFocused = false;
  while (idx < rawEvents.length) {
    const current = rawEvents[idx]!;
    const currentNorm = normalizeEventCoords(current, recordedWidth, recordedHeight);

    if (isSoftKeyboardCandidate(current, currentNorm.yNorm, inputFocused)) {
      const keyboardRun: RawTraceEvent[] = [current];
      let cursor = idx + 1;
      let endedBySubmit = isImeSubmitLabel(current.uiLabel);
      while (!endedBySubmit && cursor < rawEvents.length) {
        const prev = keyboardRun[keyboardRun.length - 1]!;
        const next = rawEvents[cursor]!;
        const nextNorm = normalizeEventCoords(next, recordedWidth, recordedHeight);
        const deltaMs = next.timestampMs - prev.timestampMs;
        if (!isSoftKeyboardCandidate(next, nextNorm.yNorm, inputFocused) || deltaMs < 0) {
          break;
        }
        keyboardRun.push(next);
        cursor += 1;
        if (isImeSubmitLabel(next.uiLabel)) {
          endedBySubmit = true;
        }
      }

      const paramName = parameters.length === 0 ? 'query' : `input_${parameters.length + 1}`;
      parameters.push(paramName);
      steps.push({
        index: steps.length,
        op: 'type_parameter',
        target: `ime.param.${paramName}`,
        params: {
          parameter: paramName,
          collapsedKeystrokes: keyboardRun.length,
          replay_allowed: false,
        },
        postcondition: `parameter_${paramName}_entered`,
        risk: 'low',
      });
      if (endedBySubmit) {
        inputFocused = false;
      }
      idx = cursor;
      continue;
    }

    const label = current.uiLabel?.trim() || `${current.kind}_${idx + 1}`;
    const role = inferAnchorRole(current.uiLabel, currentNorm.yNorm);

    anchors.push({
      role,
      label,
      xNorm: currentNorm.xNorm,
      yNorm: currentNorm.yNorm,
      stability: role === 'list_item' ? 'contextual' : 'semi_static',
    });

    if (isPaymentLabel(current.uiLabel)) {
      matchedPaymentLabels.push(label);
      break;
    }

    if (current.kind === 'swipe') {
      inputFocused = false;
      const endXNorm =
        typeof current.endX === 'number' && Number.isFinite(current.endX)
          ? clampUnit(current.endX / safeRecordedWidth)
          : currentNorm.xNorm;
      const endYNorm =
        typeof current.endY === 'number' && Number.isFinite(current.endY)
          ? clampUnit(current.endY / safeRecordedHeight)
          : currentNorm.yNorm;
      const swipeParams: Record<string, string | number | boolean> = {
        xNorm: currentNorm.xNorm,
        yNorm: currentNorm.yNorm,
        endXNorm,
        endYNorm,
      };
      if (typeof current.durationMs === 'number' && Number.isFinite(current.durationMs) && current.durationMs > 0) {
        swipeParams.durationMs = Math.max(1, Math.round(current.durationMs));
      }
      steps.push({
        index: steps.length,
        op: 'swipe_norm_vector',
        target: label,
        params: swipeParams,
        postcondition: `viewport_updated_after_${label}`,
        risk: 'low',
      });
    } else {
      inputFocused = role === 'search_trigger' || role === 'text_input';
      steps.push({
        index: steps.length,
        op: 'tap_norm_anchor',
        target: label,
        params: {
          xNorm: currentNorm.xNorm,
          yNorm: currentNorm.yNorm,
        },
        postcondition: `anchor_${label}_activated`,
        risk: role === 'submit_action' ? 'medium' : 'low',
      });
    }

    idx += 1;
  }

  const touchesPayment = matchedPaymentLabels.length > 0 || isPaymentLabel(name);
  if (touchesPayment) {
    steps.push({
      index: steps.length,
      op: 'checkout_handoff_fence',
      target: 'cashier.payment_sheet',
      params: {
        handoffDisplayId: 0,
        autoPayBlocked: true,
        triggerLabel: matchedPaymentLabels[0] ?? name,
      },
      postcondition: 'handoff_to_physical_display_0_for_human_payment',
      risk: 'critical',
    });
  }

  // Include normalized replay coordinates and duration without tying identity to the recording resolution.
  const actions = steps.map(({ op, target, params }) =>
    op === 'tap_norm_anchor' || op === 'swipe_norm_vector' ? JSON.stringify([op, target, params]) : `${op}:${target}`,
  );
  const fingerprint = sha256Hex(`${scenarioId}|${targetPackage}|${name}|${actions.join(',')}`).slice(0, 10);

  return {
    skillId: `skill.induced.${scenarioId}.${fingerprint}`,
    scenarioId,
    name,
    targetPackage,
    minimumStage: inferMinimumStage(scenarioId, rawEvents.length),
    fastPathEligible: scenarioId !== 'termux_devops',
    confidence: rawEvents.length >= 2 ? 0.92 : 0.85,
    parameters,
    anchors,
    steps,
    boundedRepairRule: touchesPayment
      ? 'Allow at most 1 AssistStructure compact dump_id re-anchor on non-payment steps; hard-stop at checkout_handoff_fence and transfer cashier to display 0.'
      : 'Allow at most 1 AssistStructure compact dump_id re-anchor when normalized anchor drifts; abort fail-closed on package mismatch.',
  };
}
