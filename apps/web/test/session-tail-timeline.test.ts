import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { mergeSiblingBranchDescriptors, type SessionPaginationState } from '../src/state/productSessionPagination';
import { buildSiblingBranchIndex } from '../src/state/productSessionTree';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import type { OsmatProductStore } from '../src/types/product';
import { makeLinearEntries, makeSession } from './sessionTailFixtures';

it('merges server sibling-fork descriptors and renders the timeline load-earlier button when hasMoreOlder is true', () => {
  const activeEntries = makeLinearEntries(4, 't');
  const serverSiblings = {
    't-2': {
      index: 1,
      total: 2,
      prevLeafId: 'alt-leaf',
      nextLeafId: null,
      siblings: [
        { entryId: 'alt-2', leafId: 'alt-leaf' },
        { entryId: 't-2', leafId: 't-4' },
      ],
    },
  };
  const localIndex = buildSiblingBranchIndex(activeEntries);
  expect(localIndex.size).toBe(0);
  const merged = mergeSiblingBranchDescriptors(localIndex, serverSiblings, activeEntries);
  expect(merged.get('t-2')).toEqual(serverSiblings['t-2']);

  const pagination: SessionPaginationState = {
    totalEntries: 240,
    loadedOffset: 140,
    hasMoreOlder: true,
    loadingOlder: false,
    siblingBranches: serverSiblings,
  };
  const session = makeSession('sess-ui', activeEntries, 't-4');
  const store = {
    activeSession: session,
    activeSessionId: session.sessionId,
    loadOlderHistory: vi.fn(async () => true),
    models: [],
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    setFindInChatOpen: vi.fn(),
    addQuote: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    selectSession: vi.fn(),
    switchSessionBranchLeaf: vi.fn(async () => true),
    branchFromEntry: vi.fn(async () => undefined),
    connectionMode: 'server-hub',
  } as unknown as OsmatProductStore;
  const render = (activeSessionPagination: SessionPaginationState) => renderToStaticMarkup(
    createElement(I18nProvider, null, createElement(OsmatRemoteTimeline, {
      store: { ...store, activeSessionPagination }, isMobile: false,
    })),
  );
  const html = render(pagination);
  expect(html).toContain('加载更早消息');
  expect(html).toContain('2/2');
  expect(render({ ...pagination, loadingOlder: true })).toContain('正在加载更早消息…');
  const errorHtml = render({ ...pagination, olderHistoryError: 'load_failed' });
  expect(errorHtml).toContain('role="alert"');
  expect(errorHtml).toContain('重试加载更早消息');
});
