/**
 * Behavioral regression tests for nested subagent row React key stability and
 * keyboard focus retention across synthetic/candidate-to-bound promotion.
 * Author: Tanner
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { ContextSubagentsPanel } from '../src/components/ContextSubagentsPanel';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, type AgentHubSidebarSubItem } from '../src/lib/agenthubSessionTree';
import { conversationSelectionKey } from '../src/lib/conversationList';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

class MiniNode {
  readonly nodeType: number;
  ownerDocument: MiniDocument;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];

  constructor(nodeType: number, doc: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }

  get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): MiniNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  contains(target: MiniNode | null): boolean {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      // Mirror HTML focus reset: removing the focused element drops focus to document.body.
      if (this.ownerDocument.activeElement && child.contains(this.ownerDocument.activeElement)) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
      child.parentNode = null;
    }
    return child;
  }
}

class MiniText extends MiniNode {
  private text: string;
  constructor(data: string, doc: MiniDocument) {
    super(3, doc);
    this.text = data;
  }
  get nodeValue(): string { return this.text; }
  set nodeValue(v: string) { this.text = String(v); }
  get data(): string { return this.text; }
  set data(v: string) { this.text = String(v); }
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly nodeName: string;
  readonly namespaceURI: string;
  readonly style: Record<string, string> = {};
  private readonly attrs = new Map<string, string>();
  disabled = false;

  constructor(tag: string, doc: MiniDocument, ns = 'http://www.w3.org/1999/xhtml') {
    super(1, doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.namespaceURI = ns;
  }

  get className(): string { return this.attrs.get('class') ?? ''; }
  set className(v: string) { this.attrs.set('class', v); }
  get textContent(): string {
    return this.childNodes.map((n) => (n instanceof MiniText ? n.data : n instanceof MiniElement ? n.textContent : '')).join('');
  }
  set textContent(v: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (v) this.appendChild(new MiniText(String(v), this.ownerDocument));
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === 'disabled') this.disabled = true;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  getAttributeNames(): string[] { return [...this.attrs.keys()]; }
  addEventListener(): void {}
  removeEventListener(): void {}

  focus(): void {
    if (!this.disabled) this.ownerDocument.activeElement = this;
  }

  findAll(predicate: (el: MiniElement) => boolean, out: MiniElement[] = []): MiniElement[] {
    if (predicate(this)) out.push(this);
    for (const child of this.childNodes) {
      if (child instanceof MiniElement) child.findAll(predicate, out);
    }
    return out;
  }
}

class MiniDocument extends MiniNode {
  readonly body: MiniElement;
  readonly documentElement: MiniElement;
  activeElement: MiniElement;
  readonly defaultView: unknown;

  constructor() {
    super(9, null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement('html', this);
    this.body = new MiniElement('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    this.defaultView = globalThis;
  }

  createElement(tag: string): MiniElement { return new MiniElement(tag, this); }
  createElementNS(ns: string, tag: string): MiniElement { return new MiniElement(tag, this, ns); }
  createTextNode(text: string): MiniText { return new MiniText(text, this); }
  createComment(text: string): MiniNode {
    const node = new MiniNode(8, this);
    (node as unknown as { data: string }).data = text;
    return node;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

function makeRunner(candidates: RemoteDiscoveryCandidate[] = []): RemoteRunnerInfo {
  return {
    id: 'pc-1',
    deviceName: 'Workstation',
    online: true,
    workspaces: ['/repo'],
    candidates,
    hostGeneration: 'gen-1',
    workspaceLabels: {},
    remoteFsSupported: false,
  };
}

function makeParentSession(subagentId: string): RemoteSessionInfo {
  return {
    runnerId: 'pc-1',
    hubSessionId: 'hub-parent',
    providerSessionId: 'prov-parent',
    title: 'Parent task',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'running',
    controlConnected: true,
    online: true,
    hostGeneration: 'gen-1',
    lastActivityAtMs: 1000,
    subagents: [
      { id: 'sub-raw-1', providerSessionId: subagentId, title: 'Worker Alpha', executionState: 'running' },
    ],
  };
}

function makeHubStore(runners: RemoteRunnerInfo[], sessions: RemoteSessionInfo[]): AgentHubGlobalStore {
  return {
    runners,
    sessions,
    pendingCountForSession: () => 0,
    activeSession: null,
    activeItems: [],
    fromCache: false,
    browserOnline: true,
  } as unknown as AgentHubGlobalStore;
}

let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot) {
    act(() => { activeRoot!.unmount(); });
    activeRoot = null;
  }
  vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

function installMiniDom(): { doc: MiniDocument; container: MiniElement } {
  const doc = new MiniDocument();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    document: doc,
    navigator: { userAgent: 'node' },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  vi.stubGlobal('HTMLElement', MiniElement);
  vi.stubGlobal('Element', MiniElement);
  vi.stubGlobal('Node', MiniNode);
  vi.stubGlobal('HTMLIFrameElement', class {});
  vi.stubGlobal('ShadowRoot', class {});
  return { doc, container };
}

function renderSubagentsPanel(
  root: Root,
  runners: RemoteRunnerInfo[],
  sessions: RemoteSessionInfo[],
  parentKey: string,
) {
  act(() => {
    root.render(
      createElement(
        I18nProvider,
        { initialLocale: 'en' },
        createElement(ContextSubagentsPanel, {
          hub: makeHubStore(runners, sessions),
          parentKey,
          isEn: true,
        }),
      ),
    );
  });
}

describe('nested subagent row stable React key', () => {
  it('derives identical conversationSelectionKey across synthetic, candidate, and bound subagent items and falls back to key when providerSessionId is empty', () => {
    const baseSub: Omit<AgentHubSidebarSubItem, 'key' | 'kind'> = {
      runnerId: 'pc-1',
      providerSessionId: 'Sub-Prov-1',
      title: 'Worker Alpha',
      executionState: 'running',
      status: { dotClass: 'running', badgeLabel: 'Working', badgeKind: 'shimmer' },
      pendingCount: 0,
      canOpen: true,
      depth: 1,
    };
    const synthetic: AgentHubSidebarSubItem = { ...baseSub, key: 'sub:pc-1:Sub-Prov-1', kind: 'candidate' };
    const candidate: AgentHubSidebarSubItem = { ...baseSub, key: 'cand:pc-1:Sub-Prov-1', kind: 'candidate' };
    const bound: AgentHubSidebarSubItem = {
      ...baseSub,
      key: 'bound:pc-1:hub-sub-1',
      kind: 'bound',
      hubSessionId: 'hub-sub-1',
      providerSessionId: 'sub-prov-1',
    };
    const fallback: AgentHubSidebarSubItem = {
      ...baseSub,
      key: 'sub:pc-1:fallback-only',
      kind: 'candidate',
      providerSessionId: '',
    };

    expect(conversationSelectionKey(synthetic)).toBe('pc-1/sub-prov-1');
    expect(conversationSelectionKey(candidate)).toBe('pc-1/sub-prov-1');
    expect(conversationSelectionKey(bound)).toBe('pc-1/sub-prov-1');
    expect(conversationSelectionKey(fallback)).toBe('sub:pc-1:fallback-only');
  });

  it.each(['synthetic', 'candidate'] as const)(
    'preserves subagent <button> DOM node identity and document.activeElement when a %s subagent promotes to bound',
    (initialKind) => {
      const { doc, container } = installMiniDom();
      const subProvId = 'Sub-Alpha-01';
      const parent = makeParentSession(subProvId);

      const initialRunner = initialKind === 'candidate'
        ? makeRunner([{
          providerSessionId: subProvId,
          workspacePath: '/repo',
          title: 'Worker Alpha',
          provider: 'codex',
          executionState: 'running',
          lastActivityAtMs: 1100,
          resumable: true,
          parentProviderSessionId: parent.providerSessionId,
        }])
        : makeRunner();

      const beforeModel = buildAgentHubSidebarModel({
        runners: [initialRunner],
        sessions: [parent],
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: () => 0,
        isEn: true,
      });
      const beforeParent = beforeModel.items[0]!;
      expect(beforeParent.childItems).toHaveLength(1);
      expect(beforeParent.childItems![0]!.key).toMatch(initialKind === 'candidate' ? /^cand:/ : /^sub:/);

      const parentKey = conversationSelectionKey(beforeParent);
      activeRoot = createRoot(container as unknown as Element);
      renderSubagentsPanel(activeRoot, [initialRunner], [parent], parentKey);

      const beforeButtons = container.findAll(
        (el) => el.tagName === 'BUTTON' && el.className.includes('ah-tree-subrow'),
      );
      expect(beforeButtons).toHaveLength(1);
      const focusedButton = beforeButtons[0]!;
      focusedButton.focus();
      expect(doc.activeElement).toBe(focusedButton);

      // Promote subagent to a bound remote session with the same providerSessionId (different case).
      const boundSub: RemoteSessionInfo = {
        runnerId: 'pc-1',
        hubSessionId: 'hub-sub-1',
        providerSessionId: subProvId.toLowerCase(),
        parentProviderSessionId: parent.providerSessionId,
        title: 'Worker Alpha',
        agent: 'codex',
        workspacePath: '/repo',
        executionState: 'running',
        controlConnected: true,
        online: true,
        hostGeneration: 'gen-1',
        lastActivityAtMs: 1200,
        subagents: [],
      };
      const afterRunner = makeRunner();
      const afterModel = buildAgentHubSidebarModel({
        runners: [afterRunner],
        sessions: [parent, boundSub],
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: () => 0,
        isEn: true,
      });
      const afterParent = afterModel.items[0]!;
      expect(afterParent.childItems).toHaveLength(1);
      expect(afterParent.childItems![0]!.key).toBe('bound:pc-1:hub-sub-1');
      expect(afterParent.childItems![0]!.key).not.toBe(beforeParent.childItems![0]!.key);

      renderSubagentsPanel(activeRoot, [afterRunner], [parent, boundSub], parentKey);

      const afterButtons = container.findAll(
        (el) => el.tagName === 'BUTTON' && el.className.includes('ah-tree-subrow'),
      );
      expect(afterButtons).toHaveLength(1);
      expect(afterButtons[0] === focusedButton).toBe(true);
      expect(doc.activeElement === focusedButton).toBe(true);
    },
  );
});
