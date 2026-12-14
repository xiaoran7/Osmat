import type {
  ExecutionPlane,
  HarnessMode,
  ModelCapabilityTier,
  ModelStrengthProfile,
  PluginCategory,
  ReasoningEffort,
  ResolvedHarnessMode,
  SessionEntryKind,
  TaskCategory,
  WireProtocol
} from '@osmat/protocol';
import type { MessageCatalog, OsmatLocale } from '../i18n/messages';
import type { ConnectionRuntimeMode } from '../types/product';

export const WIRE_PROTOCOL_PATHS: Record<WireProtocol, string> = {
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/v1/responses',
  'openai-completions': '/v1/chat/completions',
  'gemini-generate-content': '/v1beta/models/:streamGenerateContent'
};

export const MODEL_TIER_LABELS: Record<ModelCapabilityTier, string> = {
  frontier: '强模型',
  workhorse: '均衡模型',
  fast_weak: '轻量快速'
};

export const STRENGTH_PROFILE_LABELS: Record<ModelStrengthProfile, string> = {
  auto: '自动匹配',
  'strong-pi': '强模型 · Pi 极简',
  'weak-omo': '弱模型 · OMO 护栏',
};

export const HARNESS_MODE_LABELS: Record<HarnessMode, string> = {
  auto: '自动匹配',
  'pi-sovereign': 'Pi 极简直连',
  'omo-guarded': 'OMO 稳健护栏',
  'omo-dag': 'OMO 多步规划'
};

export const EXECUTION_PLANE_LABELS: Record<ExecutionPlane, string> = {
  'hybrid-auto': '本机与手机自动协同',
  'phone-direct-api': '手机本地运行',
  'cloud-hub': '本机桌面运行',
  'workstation-remote': '远端工作站'
};

export const SESSION_ENTRY_KIND_LABELS: Record<SessionEntryKind, string> = {
  user: '用户指令',
  assistant: '智能体回复',
  tool_call: '执行工具',
  tool_result: '工具回执',
  mode_handoff: '模式无损切换',
  system_delta: '增量提示词',
  compaction: '上下文折叠',
  context_edit: '上下文修剪',
  approval_gate: '硬件签名门禁'
};

export const REPLAY_SAFETY_LABELS: Record<'safe' | 'unsafe', string> = {
  safe: '只读幂等',
  unsafe: '含外部副作用'
};

export const RISK_LEVEL_LABELS: Record<'low' | 'medium' | 'high' | 'critical', string> = {
  low: '低敏只读',
  medium: '常规写操作',
  high: '高敏权限',
  critical: '资金高危围栏'
};

export const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: '直出响应',
  low: '轻量推理',
  medium: '均衡推理',
  high: '深度思考',
  xhigh: '极限推演'
};

export const PLUGIN_CATEGORY_LABELS: Record<PluginCategory, string> = {
  gateway: '推理路由网关',
  'workstation-fleet': '桌面工作站舰队',
  'cloud-runtime': '云端常驻服务',
  'mobile-edge': '手机端侧桥接',
  'mcp-capability': 'MCP 扩展能力',
  'artifact-bridge': '跨端交付桥接'
};

export const CONTROL_STATE_LABELS: Record<string, string> = {
  preview_readonly: '同步中',
  taken_over: '已连接',
  released: '已断开'
};

export const HOP_STATUS_LABELS: Record<string, string> = {
  selected: '首选命中',
  rate_limited_429: '429 限流切换',
  timeout: '超时切换',
  healthy_fallback: '备选接力'
};

export const DAG_STATUS_LABELS: Record<string, string> = {
  pending: '待命',
  ready: '就绪',
  running: '执行中',
  escalated: '已动态升档',
  completed: '已完成',
  failed: '异常阻断',
  skipped: '已跳过'
};

export const DAG_CATEGORY_LABELS: Record<TaskCategory, string> = {
  quick: '快速探测',
  'unspecified-low': '常规轻量',
  'unspecified-high': '常规深度',
  'visual-engineering': '界面工程',
  'deep-low': '模块分析',
  'deep-high': '架构攻坚',
  ultrabrain: '全栈推演',
  'mobile-operator': '端侧控屏',
  'multimodal-looker': '多模态识图'
};

export const DAG_RESIDENCY_LABELS: Record<string, string> = {
  resident: '内存常驻',
  queued: '队列就绪',
  persisted_only: '落盘待唤醒'
};

export const DOCTOR_STATUS_LABELS: Record<string, string> = {
  healthy: '健康就绪',
  honest_boundary: '系统物理边界',
  action_required: '待手动授权'
};

export const PARK_STATUS_LABELS: Record<string, string> = {
  parked: '零内存挂起中',
  resumed: '信号已唤醒',
  expired: '票据已过期'
};

export function labelModelTier(tier: ModelCapabilityTier | string): string {
  return (MODEL_TIER_LABELS as Record<string, string>)[tier] ?? tier;
}

export const HARNESS_MODE_LABELS_EN: Record<HarnessMode, string> = {
  auto: 'Auto Match',
  'pi-sovereign': 'Minimal Pi',
  'omo-guarded': 'Guarded OMO',
  'omo-dag': 'OMO Planner',
};

export function labelHarnessMode(mode: HarnessMode | ResolvedHarnessMode | string, locale: 'zh' | 'en' = 'zh'): string {
  const map = locale === 'en' ? HARNESS_MODE_LABELS_EN : HARNESS_MODE_LABELS;
  return (map as Record<string, string>)[mode] ?? mode;
}

export function labelStrengthProfile(profile: ModelStrengthProfile | string | undefined): string {
  if (!profile) return STRENGTH_PROFILE_LABELS.auto;
  return (STRENGTH_PROFILE_LABELS as Record<string, string>)[profile] ?? profile;
}

export function labelExecutionPlane(plane: ExecutionPlane | string): string {
  return (EXECUTION_PLANE_LABELS as Record<string, string>)[plane] ?? plane;
}

export function labelEntryKind(kind: SessionEntryKind | string): string {
  return (SESSION_ENTRY_KIND_LABELS as Record<string, string>)[kind] ?? kind;
}

export function labelReplaySafety(safety: 'safe' | 'unsafe' | string): string {
  return (REPLAY_SAFETY_LABELS as Record<string, string>)[safety] ?? safety;
}

export function labelRiskLevel(risk: 'low' | 'medium' | 'high' | 'critical' | string): string {
  return (RISK_LEVEL_LABELS as Record<string, string>)[risk] ?? risk;
}

export function labelEffort(effort: ReasoningEffort | string): string {
  return (EFFORT_LABELS as Record<string, string>)[effort] ?? effort;
}

export function labelPluginCategory(cat: PluginCategory | string): string {
  return (PLUGIN_CATEGORY_LABELS as Record<string, string>)[cat] ?? cat;
}

export function labelControlState(state: string): string {
  return CONTROL_STATE_LABELS[state] ?? state;
}

export function labelHopStatus(status: string): string {
  return HOP_STATUS_LABELS[status] ?? status;
}

export function labelDagStatus(status: string): string {
  return DAG_STATUS_LABELS[status] ?? status;
}

export function labelDagCategory(category: TaskCategory | string): string {
  return (DAG_CATEGORY_LABELS as Record<string, string>)[category] ?? category;
}

export function labelDagResidency(residency: string): string {
  return DAG_RESIDENCY_LABELS[residency] ?? residency;
}

export function labelDoctorStatus(status: string): string {
  return DOCTOR_STATUS_LABELS[status] ?? status;
}

export function labelParkStatus(status: string): string {
  return PARK_STATUS_LABELS[status] ?? status;
}

export function labelWireProtocolPath(protocol: WireProtocol | string): string {
  return (WIRE_PROTOCOL_PATHS as Record<string, string>)[protocol] ?? protocol;
}

export function formatLocalizedConnectionLabel(
  params: {
    connectionMode: ConnectionRuntimeMode;
    connectionLabel: string;
    gatewayBaseUrl?: string;
    androidStatus?: Record<string, unknown> | null;
  },
  locale: OsmatLocale,
  t: Pick<
    MessageCatalog,
    | 'connConnecting'
    | 'connDesktopHubOnPhone'
    | 'connRemoteHub'
    | 'connLocalHub'
    | 'connPhoneStandalone'
    | 'connBrowserLocal'
  >,
): string {
  if (locale === 'zh') return params.connectionLabel;
  if (params.connectionLabel === '正在连接服务…') return t.connConnecting;
  if (params.connectionMode === 'server-hub') {
    if (params.androidStatus) return t.connDesktopHubOnPhone;
    if (params.gatewayBaseUrl?.trim()) return t.connRemoteHub;
    return t.connLocalHub;
  }
  if (params.connectionMode === 'android-standalone') return t.connPhoneStandalone;
  return t.connBrowserLocal;
}
