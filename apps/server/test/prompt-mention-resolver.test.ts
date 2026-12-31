/**
 * Osmat — Server-Side Prompt `@` Mention Resolver & `POST /v1/runs/stream` Integration Tests.
 * Covers mention parsing, `@git`, `@url` (including SSRF private-IP rejection), `@terminal`,
 * `@file`/`@dir` (including `.env`/`.git`/`.ssh`/private-key/symlink exclusion), 12k/32k truncation caps,
 * and end-to-end `POST /v1/runs/stream` prompt context injection without mutating stored user history.
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import {
  MAX_MENTION_CHARS,
  MAX_TOTAL_MENTION_CHARS,
  parsePromptMentions,
  resolvePromptMentions,
} from '../src/prompt-mention-resolver.js';

const execFileAsync = promisify(execFile);

describe('Server-side prompt @ mention parser and resolver', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('parses structured and workspace mentions while ignoring code spans, code blocks, and emails', () => {
    const prompt = [
      'Review @git and @terminal:bg-9 plus @url:https://example.com/docs.',
      'Check @file:src/app.ts, @dir:src, @"My Docs/notes.md", and @README.md.',
      'Email alice@example.com or inline `@git` should be ignored.',
      '```ts\n// @file:ignored.ts\nconst x = "@url:https://ignored.example";\n```',
      'Duplicate @git should not be repeated.',
    ].join('\n');

    const parsed = parsePromptMentions(prompt);
    expect(parsed.map((m) => [m.kind, m.target])).toEqual([
      ['git', 'working-tree'],
      ['terminal', 'bg-9'],
      ['url', 'https://example.com/docs'],
      ['file', 'src/app.ts'],
      ['dir', 'src'],
      ['file', 'My Docs/notes.md'],
      ['file', 'README.md'],
    ]);
  });

  it('ignores example mentions until a matching fence closes, including unterminated blocks', () => {
    const prompt = [
      '  ~~~md', '@file:example.md', '```', '@git', '  ~~~~  ',
      '@file:actual.md', '````text', '```', '@terminal', '````',
      '@dir:src', '```', '@file:unfinished.md',
    ].join('\r\n');
    expect(parsePromptMentions(prompt).map(m => m.target)).toEqual(['actual.md', 'src']);
  });

  it.each(['\u00a0', '\u3000'])('does not close a fence on non-Markdown whitespace %j', (space) => {
    const prompt = ['~~~', `~~~${space}`, '@file:example.md', '~~~\t', '@file:actual.md'].join('\n');
    expect(parsePromptMentions(prompt).map(mention => mention.target)).toEqual(['actual.md']);
  });

  it('matches complete inline backtick runs without expanding their file examples', () => {
    const prompt = 'Use `` @file:sample.md ` @file:demo.md `` then @file:actual.md';
    expect(parsePromptMentions(prompt).map(mention => mention.target)).toEqual(['actual.md']);
  });

  it('keeps real references after unmatched ticks while skipping later paired spans', () => {
    const prompt = 'Use `` @file:actual.md and ` @file:example.md ` then @dir:src';
    expect(parsePromptMentions(prompt).map(mention => mention.target)).toEqual(['actual.md', 'src']);
  });

  it.each(['\u2028', '\u2029'])('recognizes a fence with %j in its info string', separator => {
    const prompt = [`~~~lang${separator}sample`, '@file:example.md', '~~~', '@file:actual.md'].join('\r\n');
    expect(parsePromptMentions(prompt).map(mention => mention.target)).toEqual(['actual.md']);
  });

  it.each(['\n', '\r\n'])('ignores a code span across soft line breaks but not paragraphs (%j)', newline => {
    const prompt = ['Use ``code', '@file:example.md', 'end`` @file:actual.md', '', '`` @dir:src', '', '``'].join(newline);
    expect(parsePromptMentions(prompt).map(mention => mention.target)).toEqual(['actual.md', 'src']);
  });

  it.each(['> ', '> > '])('ignores examples in quoted spans and fences (%j)', prefix => {
    for (const code of [['``code', '@file:example.md', 'end``'], ['~~~', '@file:example.md', '~~~'], ['```', '@file:example.md']]) {
      const prompt = [...code.map(line => prefix + line), '@file:actual.md'].join('\r');
      expect(parsePromptMentions(prompt).map(mention => mention.target)).toEqual(['actual.md']);
    }
  });

  it('resolves explicit @file:Makefile and @file:"My File" for root extensionless files while ignoring bare @alice prose', () => {
    expect(parsePromptMentions('Explain @file:Makefile')).toEqual([
      { raw: '@file:Makefile', kind: 'file', target: 'Makefile' },
    ]);
    expect(parsePromptMentions('Explain @file:"My File" and @dir:"My Docs"')).toEqual([
      { raw: '@file:"My File"', kind: 'file', target: 'My File' },
      { raw: '@dir:"My Docs"', kind: 'dir', target: 'My Docs' },
    ]);
    expect(parsePromptMentions('Thanks @alice for reviewing this')).toEqual([]);
  });

  it('resolves @git diff in a real git repo and returns an unresolved notice in a non-git folder', async () => {
    const nonGitDir = await makeDir('osmat-mention-nongit-');
    const nonGitRes = await resolvePromptMentions({
      prompt: 'Inspect @git',
      workspaceRoot: nonGitDir,
      hasWorkspace: true,
    });
    expect(nonGitRes.mentions[0]?.ok).toBe(false);
    expect(nonGitRes.unresolvedNotices[0]).toContain('not a Git repository');
    expect(nonGitRes.contextBlock).toContain('status="unresolved"');

    const gitDir = await makeDir('osmat-mention-git-');
    await execFileAsync('git', ['init'], { cwd: gitDir });
    await execFileAsync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: gitDir });
    await execFileAsync('git', ['config', 'user.name', 'Tanner'], { cwd: gitDir });
    await writeFile(join(gitDir, 'hello.txt'), 'line 1\n', 'utf8');
    await execFileAsync('git', ['add', 'hello.txt'], { cwd: gitDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: gitDir });
    await writeFile(join(gitDir, 'hello.txt'), 'line 1\nline 2 changed\n', 'utf8');
    await writeFile(join(gitDir, '.env'), 'SECRET_TOKEN=topsecret\n', 'utf8');

    const gitRes = await resolvePromptMentions({
      prompt: 'Check @git',
      workspaceRoot: gitDir,
      hasWorkspace: true,
    });
    expect(gitRes.mentions[0]?.ok).toBe(true);
    expect(gitRes.unresolvedNotices).toEqual([]);
    expect(gitRes.contextBlock).toContain('hello.txt');
    expect(gitRes.contextBlock).toContain('line 2 changed');
    // Sensitive .env must never leak through @git
    expect(gitRes.contextBlock).not.toContain('SECRET_TOKEN');
  });

  it('fetches public @url through executeSafeWebFetch and blocks private/loopback SSRF targets', async () => {
    const publicRes = await resolvePromptMentions({
      prompt: 'Read @url:https://docs.example.org/guide',
      hasWorkspace: false,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () =>
        new Response('<html><head><title>API Guide</title></head><body><h1>Hello Public Docs</h1></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    expect(publicRes.mentions[0]?.ok).toBe(true);
    expect(publicRes.contextBlock).toContain('API Guide');
    expect(publicRes.contextBlock).toContain('Hello Public Docs');

    const ssrfRes = await resolvePromptMentions({
      prompt: 'Probe @url:http://127.0.0.1:4200/secret and @url:http://169.254.169.254/latest/meta-data/',
      hasWorkspace: false,
    });
    expect(ssrfRes.mentions).toHaveLength(2);
    expect(ssrfRes.mentions.every((m) => !m.ok)).toBe(true);
    expect(ssrfRes.unresolvedNotices).toHaveLength(2);
    expect(ssrfRes.unresolvedNotices[0]).toMatch(/SSRF|private|loopback|blocked/i);
    expect(ssrfRes.contextBlock).toContain('status="unresolved"');
  });

  it('resolves @terminal latest/specific task logs and handles missing tasks cleanly', async () => {
    const wsDir = await makeDir('osmat-mention-term-');
    const mockManager = {
      listTasks: () => [
        {
          taskId: 'bg-old',
          command: 'npm run build',
          cwd: wsDir,
          workspaceRoot: wsDir,
          status: 'exited' as const,
          startedAt: '2026-12-26T10:00:00.000Z',
          logChars: 20,
        },
        {
          taskId: 'bg-live',
          command: 'npm run dev',
          cwd: wsDir,
          workspaceRoot: wsDir,
          status: 'running' as const,
          startedAt: '2026-12-26T10:05:00.000Z',
          logChars: 30,
        },
      ],
      getLogs: (taskId: string) => {
        if (taskId === 'bg-live') {
          return {
            ok: true as const,
            task: {
              taskId: 'bg-live',
              command: 'npm run dev',
              cwd: wsDir,
              workspaceRoot: wsDir,
              status: 'running' as const,
              startedAt: '2026-12-26T10:05:00.000Z',
              logChars: 30,
            },
            logs: 'Server listening on :5173\nError: EADDRINUSE',
          };
        }
        return { ok: false as const, error: `Unknown background taskId "${taskId}".` };
      },
    };

    const okRes = await resolvePromptMentions({
      prompt: 'Diagnose @terminal and @terminal:bg-missing',
      workspaceRoot: wsDir,
      hasWorkspace: true,
      bgProcessManager: mockManager,
    });
    expect(okRes.mentions[0]?.ok).toBe(true);
    expect(okRes.mentions[0]?.target).toBe('bg-live');
    expect(okRes.contextBlock).toContain('EADDRINUSE');
    expect(okRes.mentions[1]?.ok).toBe(false);
    expect(okRes.unresolvedNotices[0]).toContain('Unknown background taskId "bg-missing"');

    const emptyRes = await resolvePromptMentions({
      prompt: 'Check @terminal',
      workspaceRoot: wsDir,
      hasWorkspace: true,
      bgProcessManager: {
        listTasks: () => [],
        getLogs: () => ({ ok: false, error: 'none' }),
      },
    });
    expect(emptyRes.mentions[0]?.ok).toBe(false);
    expect(emptyRes.unresolvedNotices[0]).toContain('No background terminal tasks');
  });

  it('resolves @file and @dir while blocking .env, .git, .ssh, private keys, traversal, and escaping symlinks', async () => {
    const wsDir = await makeDir('osmat-mention-ws-');
    const outsideDir = await makeDir('osmat-mention-outside-');
    await mkdir(join(wsDir, 'src'), { recursive: true });
    await mkdir(join(wsDir, '.git'), { recursive: true });
    await mkdir(join(wsDir, '.ssh'), { recursive: true });
    await writeFile(join(wsDir, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');
    await writeFile(join(wsDir, '.env'), 'API_KEY=super-secret\n', 'utf8');
    await writeFile(join(wsDir, '.git', 'config'), '[core]\n', 'utf8');
    await writeFile(join(wsDir, '.ssh', 'id_rsa'), 'PRIVATE KEY DATA\n', 'utf8');
    await writeFile(join(wsDir, 'server.pem'), 'CERT PRIVATE KEY\n', 'utf8');
    await writeFile(join(outsideDir, 'leak.txt'), 'OUTSIDE SECRET\n', 'utf8');
    await symlink(join(outsideDir, 'leak.txt'), join(wsDir, 'src', 'escape-link.txt'));

    const res = await resolvePromptMentions({
      prompt: [
        'Check @file:src/app.ts @dir:src',
        'Blocked: @.env @file:.git/config @file:.ssh/id_rsa @file:server.pem @file:../escape.txt @file:src/escape-link.txt',
      ].join(' '),
      workspaceRoot: wsDir,
      hasWorkspace: true,
    });

    const byRaw = new Map(res.mentions.map((m) => [m.raw, m]));
    expect(byRaw.get('@file:src/app.ts')?.ok).toBe(true);
    expect(res.contextBlock).toContain('export const answer = 42;');
    expect(byRaw.get('@dir:src')?.ok).toBe(true);
    expect(res.contextBlock).toContain('[file] app.ts');

    for (const blocked of [
      '@.env',
      '@file:.git/config',
      '@file:.ssh/id_rsa',
      '@file:server.pem',
      '@file:../escape.txt',
      '@file:src/escape-link.txt',
    ]) {
      expect(byRaw.get(blocked)?.ok).toBe(false);
    }
    expect(res.contextBlock).not.toContain('API_KEY=super-secret');
    expect(res.contextBlock).not.toContain('PRIVATE KEY DATA');
    expect(res.contextBlock).not.toContain('CERT PRIVATE KEY');
    expect(res.contextBlock).not.toContain('OUTSIDE SECRET');
  });

  it('enforces 12,000-char per-mention and 32,000-char total budgets with explicit truncation markers', async () => {
    const wsDir = await makeDir('osmat-mention-budget-');
    await writeFile(join(wsDir, 'a.txt'), 'A'.repeat(20_000), 'utf8');
    await writeFile(join(wsDir, 'b.txt'), 'B'.repeat(20_000), 'utf8');
    await writeFile(join(wsDir, 'c.txt'), 'C'.repeat(20_000), 'utf8');
    await writeFile(join(wsDir, 'd.txt'), 'D'.repeat(20_000), 'utf8');

    const res = await resolvePromptMentions({
      prompt: 'Compare @file:a.txt @file:b.txt @file:c.txt @file:d.txt',
      workspaceRoot: wsDir,
      hasWorkspace: true,
    });

    expect(res.mentions).toHaveLength(4);
    expect(res.mentions[0]!.ok).toBe(true);
    expect(res.mentions[0]!.truncated).toBe(true);
    expect(res.mentions[0]!.content!.length).toBeLessThanOrEqual(MAX_MENTION_CHARS);
    expect(res.mentions[0]!.content).toContain(`truncated at ${MAX_MENTION_CHARS} chars`);

    expect(res.mentions[2]!.truncated).toBe(true);
    expect(res.mentions[2]!.content).toContain(`total mention budget ${MAX_TOTAL_MENTION_CHARS} chars reached`);

    // 4th mention exceeds the 32,000 total budget cleanly
    expect(res.mentions[3]!.ok).toBe(false);
    expect(res.unresolvedNotices.some((n) => n.includes('Total mention context budget'))).toBe(true);

    const totalContentChars = res.mentions.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
    expect(totalContentChars).toBeLessThanOrEqual(MAX_TOTAL_MENTION_CHARS);
  });

  it('resolves mentions in POST /v1/runs/stream, keeps original user prompt in history, and emits mention_warning on blocked targets', async () => {
    const dataDir = await makeDir('osmat-mention-srv-data-');
    const wsDir = await makeDir('osmat-mention-srv-ws-');
    await writeFile(join(wsDir, 'notes.txt'), 'Important deployment checklist\n', 'utf8');

    let capturedUserWireContent = '';
    const streamTurnOverride: WireStreamFn = async (req) => {
      const userMsg = req.messages.findLast((m) => m.role === 'user');
      capturedUserWireContent = typeof userMsg?.content === 'string' ? userMsg.content : '';
      return {
        ok: true,
        protocolUsed: req.model.preferredWireApi,
        stopReason: 'end_turn',
        text: 'Reviewed your checklist.',
        thinking: '',
        toolCalls: [],
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const server = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const originalPrompt = 'Review @file:notes.txt and @url:http://127.0.0.1/private';
    const runRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: originalPrompt,
        workspacePath: wsDir,
        modelId: 'gpt-4o',
        maxTurns: 1,
      }),
    });
    expect(runRes.status).toBe(200);
    const sseBody = await runRes.text();
    const events = sseBody
      .split(/\r?\n\r?\n/)
      .map((frame) => frame.split(/\r?\n/).find((l) => l.startsWith('data: ')))
      .filter((l): l is string => Boolean(l))
      .map((l) => JSON.parse(l.slice(6)) as { type: string; notices?: string[]; sessionId?: string });

    // 1. Model wire prompt received resolved @file content and deterministic unresolved SSRF notice
    expect(capturedUserWireContent).toContain('<attached_context_mentions>');
    expect(capturedUserWireContent).toContain('Important deployment checklist');
    expect(capturedUserWireContent).toContain('status="unresolved"');
    expect(capturedUserWireContent).toContain('127.0.0.1');

    // 2. SSE emitted mention_warning for the blocked SSRF URL and completed normally
    const warningEv = events.find((e) => e.type === 'mention_warning');
    expect(warningEv).toBeDefined();
    expect(warningEv?.notices?.some((n) => n.includes('127.0.0.1'))).toBe(true);
    expect(events.some((e) => e.type === 'run_done')).toBe(true);

    // 3. Stored conversation history preserves the original user prompt without injected context bloat
    const sessionId = events.find((e) => e.sessionId)?.sessionId;
    expect(sessionId).toBeTruthy();
    const sessionRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId!)}`);
    const sessionJson = (await sessionRes.json()) as { session: { entries: Array<{ kind: string; content: string }> } };
    const userEntry = sessionJson.session.entries.find((e) => e.kind === 'user');
    expect(userEntry?.content).toBe(originalPrompt);
    expect(userEntry?.content).not.toContain('<attached_context_mentions>');
  });
});
