/**
 * Standing assistants with their own persona, memory and conversation (`bot-service.ts`).
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DeclarativeMemoryStore } from '@osmat/harness';
import type { Bot, BotView, DeclarativeMemoryState, DeclarativeMemoryStorePort, MemoryMutationResult } from '@osmat/protocol';
import type { SessionRunSettings } from './product-store-helpers.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';

const MAX_BOTS = 30;
const MAX_PERSONA_CHARS = 8_000;

export class BotError extends Error {}

export interface BotHost {
  /** Facts about the user, shared by every assistant. */
  userMemory: DeclarativeMemoryStorePort;
  createSession(name: string, input: Partial<SessionRunSettings>): string;
  /** Null once the conversation was deleted. */
  session(sessionId: string): { settings: SessionRunSettings; running: boolean } | null;
  schedules(sessionId: string): BotView['schedules'];
  /** Moves the scheduled tasks of a conversation to another one, or switches them off. */
  retargetSchedules(from: string, to: string | null): void;
  /** Conversations keep the memory they started with in their prompt; this makes the next run read it again. */
  refreshPrompt(sessionId: string): void;
  /** Scrubs any shared workspace dream summary that previously harvested turns from this session. */
  purgeDreamSession(sessionId: string): void;
}

/** `MEMORY.md` belongs to the assistant; `USER.md` is the shared one. */
class BotMemory implements DeclarativeMemoryStorePort {
  constructor(private readonly own: DeclarativeMemoryStore, private readonly shared: DeclarativeMemoryStorePort, private readonly save: (text: string) => void) {}

  getState(): DeclarativeMemoryState {
    const { userEntries, userChars, userLimit } = this.shared.getState();
    return { ...this.own.getState(), userEntries, userChars, userLimit };
  }

  mutate(params: Parameters<DeclarativeMemoryStorePort['mutate']>[0]): MemoryMutationResult {
    const result = (params.target === 'USER.md' ? this.shared : this.own).mutate(params);
    if (result.ok && params.action !== 'read' && params.target === 'MEMORY.md') this.save(this.own.serialize('MEMORY.md'));
    return { ...result, state: this.getState() };
  }
}

export class BotService {
  private bots: Bot[] = [];
  private readonly memories = new Map<string, BotMemory>();
  private readonly filePath: string | null;

  constructor(private readonly host: BotHost, private readonly dataDir: string | null) {
    this.filePath = dataDir ? join(dataDir, 'bots.json') : null;
    if (this.filePath && existsSync(this.filePath)) this.load(this.filePath);
  }

  list(): BotView[] {
    return this.bots.map((bot) => this.view(bot));
  }

  create(input: Record<string, unknown>): BotView {
    if (this.bots.length >= MAX_BOTS) throw new BotError(`最多保存 ${MAX_BOTS} 个助手。`);
    const stamp = new Date().toISOString();
    const bot: Bot = { id: `bot_${randomUUID().slice(0, 8)}`, ...this.profile(input), createdAt: stamp, updatedAt: stamp };
    bot.sessionId = this.host.createSession(bot.name, this.sessionInput(input));
    this.bots.push(bot);
    this.save();
    return this.view(bot);
  }

  update(id: string, input: Record<string, unknown>): BotView {
    const bot = this.require(id);
    const profile = this.profile({ name: bot.name, persona: bot.persona, ...input });
    const updated = { ...bot, ...profile, updatedAt: new Date().toISOString() };
    this.save(this.bots.map(item => item === bot ? updated : item));
    return this.view(updated);
  }

  /**
   * Starts a new conversation; persona, memory, run settings and scheduled tasks carry over, the old conversation stays as an ordinary one.
   * When the old one was deleted its harness mode is unknown, so its tasks come along switched off.
   */
  restart(id: string, input: Record<string, unknown>): BotView {
    const bot = this.require(id);
    const previous = bot.sessionId ? this.host.session(bot.sessionId) : null;
    if (previous?.running) throw new BotError('这个助手正在运行，请等它结束。');
    const given = this.sessionInput(input);
    if (bot.sessionId) this.host.purgeDreamSession(bot.sessionId);
    const next = this.host.createSession(bot.name, {
      ...previous?.settings, ...(given.modelId ? { modelId: given.modelId } : {}), ...(given.workspacePath ? { workspacePath: given.workspacePath } : {}),
    });
    if (bot.sessionId) {
      if (!previous) this.host.retargetSchedules(bot.sessionId, null);
      this.host.retargetSchedules(bot.sessionId, next);
    }
    const old = bot.sessionId;
    bot.sessionId = next;
    this.save();
    if (old) this.host.refreshPrompt(old);
    return this.view(bot);
  }

  /** The conversation stays; its scheduled tasks are switched off because they were written for the assistant. */
  remove(id: string): void {
    const bot = this.require(id);
    if (bot.sessionId && this.host.session(bot.sessionId)?.running) throw new BotError('这个助手正在运行，请等它结束。');
    if (bot.sessionId) this.host.purgeDreamSession(bot.sessionId);
    this.save(this.bots.filter((item) => item !== bot));
    if (bot.sessionId) {
      this.host.retargetSchedules(bot.sessionId, null);
      this.host.refreshPrompt(bot.sessionId);
    }
    this.memories.delete(id);
    if (this.dataDir) rmSync(join(this.dataDir, 'bots', id), { recursive: true, force: true });
  }

  forget(id: string, entry: unknown): BotView {
    const bot = this.require(id);
    // A run keeps the memory it started with and would write it back into later prompts.
    if (bot.sessionId && this.host.session(bot.sessionId)?.running) throw new BotError('这个助手正在运行，请等它结束。');
    if (typeof entry !== 'string' || !this.memoryOf(bot).getState().memoryEntries.includes(entry)) throw new BotError('找不到这条记忆，可能已被改动。');
    const result = this.memoryOf(bot).mutate({ action: 'remove', target: 'MEMORY.md', oldText: entry });
    if (!result.ok) throw new BotError(result.error ?? '删除失败。');
    if (bot.sessionId) this.host.refreshPrompt(bot.sessionId);
    return this.view(bot);
  }

  forSession(sessionId: string): { bot: Bot; memory: DeclarativeMemoryStorePort } | null {
    const bot = sessionId ? this.bots.find((item) => item.sessionId === sessionId) : undefined;
    return bot ? { bot, memory: this.memoryOf(bot) } : null;
  }

  private memoryOf(bot: Bot): BotMemory {
    let memory = this.memories.get(bot.id);
    if (!memory) {
      const file = this.dataDir ? join(this.dataDir, 'bots', bot.id, 'MEMORY.md') : null;
      const own = new DeclarativeMemoryStore({ memoryRaw: file && existsSync(file) ? readFileSync(file, 'utf8') : '' });
      memory = new BotMemory(own, this.host.userMemory, (text) => {
        if (!file) return;
        mkdirSync(join(file, '..'), { recursive: true });
        writeAtomicUtf8Sync(file, text);
      });
      this.memories.set(bot.id, memory);
    }
    return memory;
  }

  private profile(input: Record<string, unknown>): { name: string; persona: string } {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const persona = typeof input.persona === 'string' ? input.persona.trim() : '';
    if (!name || name.length > 40 || /[\r\n]/.test(name)) throw new BotError('名称须为 1 到 40 字，且不能换行。');
    if (!persona || persona.length > MAX_PERSONA_CHARS) throw new BotError(`设定须为 1 到 ${MAX_PERSONA_CHARS} 字。`);
    return { name, persona };
  }

  private sessionInput(input: Record<string, unknown>): { modelId?: string; workspacePath?: string } {
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
    return { modelId: text(input.modelId), workspacePath: text(input.workspacePath) };
  }

  private view(bot: Bot): BotView {
    const session = bot.sessionId ? this.host.session(bot.sessionId) : null;
    return {
      ...bot, sessionId: session ? bot.sessionId : undefined, modelId: session?.settings.modelId, workspacePath: session?.settings.workspacePath, running: session?.running ?? false,
      schedules: bot.sessionId ? this.host.schedules(bot.sessionId) : [], memory: this.memoryOf(bot).getState().memoryEntries,
    };
  }

  private require(id: string): Bot {
    const bot = this.bots.find((item) => item.id === id);
    if (!bot) throw new BotError('找不到这个助手。');
    return bot;
  }

  private load(filePath: string): void {
    try {
      const saved = JSON.parse(readFileSync(filePath, 'utf8')) as { bots: Bot[] };
      if (!Array.isArray(saved.bots)) throw new Error('unexpected shape');
      this.bots = saved.bots;
    } catch (err) {
      const backup = `${filePath}.corrupt-${Date.now()}`;
      renameSync(filePath, backup);
      console.error(`[osmat-hub] bots.json is unreadable and was moved to ${backup}`, err);
    }
  }

  private save(bots = this.bots): void {
    if (this.filePath) writeAtomicUtf8Sync(this.filePath, `${JSON.stringify({ bots }, null, 2)}\n`);
    this.bots = bots;
  }
}
