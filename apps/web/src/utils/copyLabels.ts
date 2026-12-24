import type { TaskCategory } from '@osmat/protocol';
import type { MessageCatalog, OsmatLocale } from '../i18n/messages';
import type { ConnectionRuntimeMode } from '../types/product';

const DAG_STATUS_LABELS: Record<string, string> = {
  pending: '待命',
  ready: '就绪',
  running: '执行中',
  escalated: '已动态升档',
  completed: '已完成',
  failed: '异常阻断',
  skipped: '已跳过'
};

const DAG_CATEGORY_LABELS: Record<TaskCategory, string> = {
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

export function labelDagStatus(status: string): string {
  return DAG_STATUS_LABELS[status] ?? status;
}

export function labelDagCategory(category: TaskCategory | string): string {
  return (DAG_CATEGORY_LABELS as Record<string, string>)[category] ?? category;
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
  if (params.connectionMode === 'platform-gateway') {
    return 'Cloud gateway connected';
  }
  if (params.connectionMode === 'android-standalone') return t.connPhoneStandalone;
  return t.connBrowserLocal;
}
