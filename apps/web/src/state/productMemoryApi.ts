/**
 * Osmat — Declarative Memory API helper (`productMemoryApi.ts`).
 * Extracted from `productApiClient.ts` to keep `productApiClient.ts` under the 800-line cap.
 * Author: Tanner
 */
import type { MemoryMutationResult, MemoryTargetFile } from '@osmat/protocol';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from './productApiClient';
import { getActiveConnectionInfo } from './productBootstrapConn';
import {
  EMPTY_DECLARATIVE_MEMORY, finishStandaloneMemoryWrite, getStandaloneMemoryStore, mutateStandaloneMemory,
} from './productSseClient';

const FALLBACK_ANDROID_MEMORY_ERROR = '保存记忆失败，请检查手机服务连接';

function extractServerError(data: Record<string, unknown> | null): string | undefined {
  if (typeof data?.message === 'string' && data.message.trim()) return data.message.trim();
  if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim();
  return undefined;
}

export async function mutateProductMemory(params: {
  action: 'add' | 'patch' | 'remove';
  target: MemoryTargetFile;
  content?: string;
  oldText?: string;
}): Promise<MemoryMutationResult> {
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub') {
    const res = await fetchProductJson(resolveHubApiUrl('/v1/memory'), jsonPost('POST', params));
    if (res.data && typeof res.data.ok === 'boolean' && res.data.state) {
      return res.data as unknown as MemoryMutationResult;
    }
  }
  if (mode === 'android-standalone') {
    const store = await getStandaloneMemoryStore();
    const { DeclarativeMemoryStore } = await import('@osmat/harness/memory-and-skills');
    const preview = new DeclarativeMemoryStore(store.getState());
    const result = preview.mutate(params);
    if (!result.ok) return result;
    const field = params.target === 'USER.md' ? 'userMd' : 'memoryMd';
    const res = await fetchProductJson(
      resolveHubApiUrl('/v1/memory'),
      jsonPost('POST', { [field]: preview.serialize(params.target) }),
    );
    const current = finishStandaloneMemoryWrite(store, res.ok && res.data?.ok === true ? preview : undefined);
    if (current === preview) return result;
    const state = current?.getState() ?? EMPTY_DECLARATIVE_MEMORY;
    return {
      ...result,
      ok: false,
      entries: [...(params.target === 'USER.md' ? state.userEntries : state.memoryEntries)],
      charsUsed: params.target === 'USER.md' ? state.userChars : state.memoryChars,
      error: current === store ? extractServerError(res.data) ?? FALLBACK_ANDROID_MEMORY_ERROR : '记忆已切换，请重新确认',
      state,
    };
  }
  const { result } = await mutateStandaloneMemory(params, mode);
  return result;
}
