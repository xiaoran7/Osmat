/**
 * Task board whose cards run in their own conversations (`board-service.ts`).
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { BOARD_COLUMNS, type BoardCard, type BoardColumn, type TaskBoard } from '@osmat/protocol';
import type { HeadlessRunResult } from './headless-run.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';

const MAX_CARDS = 200;
const MAX_TEXT_CHARS = 20_000;
const MAX_CONCURRENT_RUNS = 4;
const TICK_MS = 2_000;

export class BoardError extends Error {}

export interface BoardHost {
  createSession(card: BoardCard): string;
  sessionExists(sessionId: string): boolean;
  /** Whether the conversation has any entries; a run rejected before it began leaves none. */
  sessionStarted(sessionId: string): boolean;
  sessionState(sessionId: string): 'idle' | 'running' | 'awaiting_approval';
  /** The registered directory for `path`, or the default one without a path; null when it is not registered. */
  resolveWorkspace(path?: string): string | null;
  run(card: BoardCard, runId: string, prompt: string): Promise<HeadlessRunResult>;
  abort(sessionId: string): void;
}

export class BoardService {
  private board: TaskBoard = { parallel: 0, cards: [] };
  /** Runs this service started, by card id. */
  private readonly active = new Map<string, string>();
  private readonly filePath: string | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly host: BoardHost, dataDir: string | null, private readonly now: () => number = Date.now) {
    this.filePath = dataDir ? join(dataDir, 'board.json') : null;
    if (this.filePath && existsSync(this.filePath)) this.load(this.filePath);
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
  }

  get(): TaskBoard {
    return { parallel: this.board.parallel, cards: this.board.cards.map((card) => this.view(card)) };
  }

  setParallel(parallel: unknown): void {
    if (typeof parallel !== 'number' || !Number.isInteger(parallel) || parallel < 0 || parallel > MAX_CONCURRENT_RUNS) {
      throw new BoardError(`parallel 须为 0 到 ${MAX_CONCURRENT_RUNS} 的整数。`);
    }
    this.save({ ...this.board, parallel });
    this.tick();
  }

  add(inputs: ReadonlyArray<Record<string, unknown>>): BoardCard[] {
    if (inputs.length === 0) throw new BoardError('至少要有一张卡片。');
    if (this.board.cards.length + inputs.length > MAX_CARDS) throw new BoardError(`看板最多保存 ${MAX_CARDS} 张卡片。`);
    const stamp = this.stamp();
    const cards = inputs.map((input) => this.validate({
      id: `card_${randomUUID().slice(0, 8)}`, title: '', body: '', workspacePath: '', column: 'todo', createdAt: stamp, updatedAt: stamp,
    }, input));
    this.save({ ...this.board, cards: [...this.board.cards, ...cards] });
    this.tick();
    return cards.map((card) => this.view(this.require(card.id)));
  }

  update(id: string, input: Record<string, unknown>): BoardCard {
    const card = this.require(id);
    if (card.column === 'doing') throw new BoardError('这张卡片正在运行，请等它停下再修改。');
    const updated = { ...this.validate(card, input), updatedAt: this.stamp() };
    if (updated.workspacePath !== card.workspacePath) throw new BoardError('卡片创建后不能更换工作区。');
    this.save({ ...this.board, cards: this.board.cards.map((item) => item === card ? updated : item) });
    return this.view(updated);
  }

  remove(id: string): void {
    const card = this.require(id);
    this.save({ ...this.board, cards: this.board.cards.filter((item) => item !== card) });
    if (card.column === 'doing' && card.sessionId) this.host.abort(card.sessionId);
  }

  /** Taking a card out of `doing` stops its run. */
  move(id: string, column: unknown): BoardCard {
    const card = this.require(id);
    if (!BOARD_COLUMNS.includes(column as BoardColumn)) throw new BoardError(`column 须为 ${BOARD_COLUMNS.join('、')} 之一。`);
    if (column === card.column) return this.view(card);
    if (column === 'doing') return this.run(id);
    const moved = this.moved(card, column as BoardColumn);
    this.save(this.withCardLast(moved));
    if (card.column === 'doing' && card.sessionId) this.host.abort(card.sessionId);
    return this.view(moved);
  }

  /** Starts a card, or continues its conversation with `followUp`. */
  run(id: string, followUp?: string): BoardCard {
    const card = this.require(id);
    const text = followUp?.trim();
    if (followUp !== undefined && (!text || text.length > MAX_TEXT_CHARS)) throw new BoardError(`追问内容须为 1 到 ${MAX_TEXT_CHARS} 字。`);
    if (card.column === 'doing' || this.isBusy(card)) throw new BoardError('这张卡片正在运行。');
    if (this.active.size >= MAX_CONCURRENT_RUNS) throw new BoardError(`已有 ${MAX_CONCURRENT_RUNS} 张卡片在运行，请稍后再试。`);
    this.launch(card, text);
    return this.view(this.require(id));
  }

  tick(): void {
    if (this.disposed) return;
    let changed = false;
    for (const card of this.board.cards) {
      if (!card.sessionId || this.active.has(card.id) || (card.column !== 'doing' && card.column !== 'review')) continue;
      // The user can also work in the card's conversation directly; the card follows it.
      const column = this.host.sessionState(card.sessionId) === 'idle' ? 'review' : 'doing';
      if (column === card.column) continue;
      const moved = this.moved(card, column);
      if (column === 'doing') delete moved.lastReply;
      this.board = this.withCardLast(moved);
      changed = true;
    }
    if (changed) this.saveInBackground();
    const doing = () => this.board.cards.filter((card) => card.column === 'doing').length;
    while (doing() < this.board.parallel && this.active.size < MAX_CONCURRENT_RUNS) {
      const next = this.board.cards.find((card) => card.column === 'todo' && !this.isBusy(card));
      if (!next) break;
      try {
        this.launch(next);
      } catch (err) {
        console.error('[osmat-hub] board.json could not be saved', err);
        break;
      }
    }
  }

  /** Starting a run in a busy conversation would end the one the user has there. */
  private isBusy(card: BoardCard): boolean {
    return this.active.has(card.id) || Boolean(card.sessionId && this.host.sessionState(card.sessionId) !== 'idle');
  }

  private launch(source: BoardCard, followUp?: string): void {
    const card = this.moved(source, 'doing');
    delete card.lastReply;
    if (card.sessionId && !this.host.sessionExists(card.sessionId)) delete card.sessionId;
    // Without a conversation to continue, the run has not seen the card yet.
    const task = followUp && card.sessionId && this.host.sessionStarted(card.sessionId) ? [followUp] : [card.title, card.body, followUp];
    this.save(this.withCardLast(card));
    const runId = `card_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.active.set(card.id, runId);
    void this.execute(card, runId, task.filter(Boolean).join('\n\n'));
  }

  private async execute(card: BoardCard, runId: string, prompt: string): Promise<void> {
    let result: HeadlessRunResult;
    try {
      if (!card.sessionId) {
        card.sessionId = this.host.createSession(card);
        this.save();
      }
      result = await this.host.run(card, runId, prompt);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (this.disposed) return;
    this.active.delete(card.id);
    // Moved out of `doing` means the user stopped it; a replaced run leaves the card following the newer one.
    if (this.board.cards.includes(card) && !result.superseded) {
      // A failed card waits in review: back in `todo`, automatic runs would start it again and again.
      const reviewed = this.moved(card, 'review');
      if (result.ok) reviewed.lastReply = (result.reply ?? '').slice(0, 2_000);
      else reviewed.error = result.error ?? '运行失败。';
      this.board = this.withCardLast(reviewed);
    }
    this.saveInBackground();
    this.tick();
  }

  private moved(card: BoardCard, column: BoardColumn): BoardCard {
    const moved = { ...card, column, updatedAt: this.stamp() };
    delete moved.error;
    return moved;
  }

  /** The target column lists the most recent arrival last. */
  private withCardLast(card: BoardCard): TaskBoard {
    return { ...this.board, cards: [...this.board.cards.filter((item) => item.id !== card.id), card] };
  }

  private validate(base: BoardCard, input: Record<string, unknown>): BoardCard {
    const text = (key: string, fallback = ''): string => {
      const value = input[key];
      if (value === undefined) return fallback;
      if (typeof value !== 'string') throw new BoardError(`${key} 须为文本。`);
      return value.trim();
    };
    const card: BoardCard = { ...base, title: text('title', base.title), body: text('body', base.body), modelId: text('modelId', base.modelId) || undefined };
    if (!card.title || card.title.length > 200) throw new BoardError('标题须为 1 到 200 字。');
    if (card.body.length > MAX_TEXT_CHARS) throw new BoardError(`说明最多 ${MAX_TEXT_CHARS} 字。`);
    const resolved = this.host.resolveWorkspace(text('workspacePath', base.workspacePath) || undefined);
    if (!resolved) throw new BoardError('这个工作区没有登记。');
    card.workspacePath = resolved;
    return card;
  }

  private view(card: BoardCard): BoardCard {
    const live = card.sessionId && this.host.sessionExists(card.sessionId) ? card.sessionId : undefined;
    return { ...card, sessionId: live, needsApproval: live !== undefined && this.host.sessionState(live) === 'awaiting_approval' };
  }

  private require(id: string): BoardCard {
    const card = this.board.cards.find((item) => item.id === id);
    if (!card) throw new BoardError('找不到这张卡片。');
    return card;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private load(filePath: string): void {
    try {
      const saved = JSON.parse(readFileSync(filePath, 'utf8')) as TaskBoard;
      if (!Array.isArray(saved.cards) || typeof saved.parallel !== 'number') throw new Error('unexpected shape');
      this.board = saved;
      for (const card of saved.cards) {
        if (card.column === 'doing') Object.assign(card, { column: 'review', error: '服务在运行期间停止，结果未确认。' });
      }
    } catch (err) {
      const backup = `${filePath}.corrupt-${this.now()}`;
      renameSync(filePath, backup);
      console.error(`[osmat-hub] board.json is unreadable and was moved to ${backup}`, err);
    }
  }

  /** Timer and run callbacks have no caller to report to; a full disk must not take the hub down. */
  private saveInBackground(): void {
    try {
      this.save();
    } catch (err) {
      console.error('[osmat-hub] board.json could not be saved', err);
    }
  }

  private save(board = this.board): void {
    if (this.filePath) writeAtomicUtf8Sync(this.filePath, `${JSON.stringify(board, null, 2)}\n`);
    this.board = board;
  }
}
