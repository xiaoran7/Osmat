import { describe, expect, it } from 'vitest';
import { evaluateKibitzerMemoryNudge } from '../src/index.js';

describe('@osmat/plugins Kibitzer memory grammar & immutability gate', () => {
  it('blocks attempts to mutate human-authored agreement rules (AGENTS.md / CLAUDE.md)', () => {
    const res = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：端口 4390 为本地控制面默认监听地址。',
      mutatesHumanRule: true,
    });
    expect(res.accepted).toBe(false);
    expect(res.rejectionReason).toBe('human_agreement_mutation_blocked');
    expect(res.humanRuleImmutable).toBe(true);
    expect(res.promptCachePreserved).toBe(true);
  });

  it('rejects memory snapshots exceeding the 200-line cap while allowing <= 200 lines', () => {
    const overCap = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：SQLite WAL 检查点间隔为 60 秒。',
      injectedLinesCount: 201,
    });
    expect(overCap.accepted).toBe(false);
    expect(overCap.rejectionReason).toBe('exceeds_200_line_cap');
    expect(overCap.within200LineCap).toBe(false);
    expect(overCap.injectedLinesCount).toBe(201);

    const exactCap = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：SQLite WAL 检查点间隔为 60 秒。',
      injectedLinesCount: 200,
    });
    expect(exactCap.accepted).toBe(true);
    expect(exactCap.within200LineCap).toBe(true);

    const multilineNudge = Array.from({ length: 205 }, (_, i) => `事实记录 ${i}`).join('\n');
    expect(evaluateKibitzerMemoryNudge({ nudgeText: multilineNudge }).accepted).toBe(false);
  });

  it('rejects second-person address (EN + ZH) and emits a declarative rewrittenSuggestion', () => {
    const zh = evaluateKibitzerMemoryNudge({
      nudgeText: '请你修改你的本地配置文件并重启开发服务',
    });
    expect(zh.accepted).toBe(false);
    expect(zh.rejectionReason).toBe('second_person_address_detected');
    expect(zh.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: zh.rewrittenSuggestion! }).accepted).toBe(true);

    const en = evaluateKibitzerMemoryNudge({
      nudgeText: 'You should inspect your port bindings on localhost:4390.',
    });
    expect(en.accepted).toBe(false);
    expect(en.rejectionReason).toBe('second_person_address_detected');
    expect(en.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: en.rewrittenSuggestion! }).accepted).toBe(true);
  });

  it('rejects imperative commands (EN + ZH) and emits a safe declarative suggestion', () => {
    const zhImp = evaluateKibitzerMemoryNudge({
      nudgeText: '严禁直接覆盖生产环境 SQLite 数据库文件',
    });
    expect(zhImp.accepted).toBe(false);
    expect(zhImp.rejectionReason).toBe('imperative_command_detected');
    expect(zhImp.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: zhImp.rewrittenSuggestion! }).accepted).toBe(true);

    const enImp = evaluateKibitzerMemoryNudge({
      nudgeText: 'Never execute destructive migrations without a backup.',
    });
    expect(enImp.accepted).toBe(false);
    expect(enImp.rejectionReason).toBe('imperative_command_detected');
    expect(enImp.rewrittenSuggestion).toMatch(/^历史笔记记录：/);
    expect(evaluateKibitzerMemoryNudge({ nudgeText: enImp.rewrittenSuggestion! }).accepted).toBe(true);

    expect(evaluateKibitzerMemoryNudge({ nudgeText: '第一行正常。\n- 严禁修改任何配置' }).accepted).toBe(false);
  });

  it('accepts neutral third-person declarative notes with cache-pinned commit SHA', () => {
    const defaultPin = evaluateKibitzerMemoryNudge({
      nudgeText: '历史笔记记录：上次构建在 Windows 11 Node 22 下耗时 1.4 秒，零警告。',
    });
    expect(defaultPin).toEqual({
      accepted: true,
      pinnedCommitSha: 'git:9c4e2a1f',
      promptCachePreserved: true,
      injectedLinesCount: 120,
      within200LineCap: true,
      humanRuleImmutable: true,
    });

    const customPin = evaluateKibitzerMemoryNudge({
      nudgeText: 'Prior session note: port 4390 serves SSE events with Last-Event-ID replay.',
      pinnedCommitSha: 'git:7ab31d02',
      injectedLinesCount: 84,
    });
    expect(customPin.accepted).toBe(true);
    expect(customPin.pinnedCommitSha).toBe('git:7ab31d02');
    expect(customPin.promptCachePreserved).toBe(true);
    expect(customPin.injectedLinesCount).toBe(84);
  });
});
