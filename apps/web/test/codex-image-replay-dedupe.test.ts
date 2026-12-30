import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MessageImage, RemoteCommandRecord } from '@xiaoran7/agenthub-remote-core/fold';
import { AgentHubMessageCard } from '../src/components/AgentHubMessageCard';
import { dedupeAdjacentReplayUserItems, type RemoteTranscriptItem } from '../src/lib/agenthubRemoteFold';
import { codexDisplayItem } from '../src/lib/codexTranscript';

interface ReplayCase {
  label: string;
  snapshot: RemoteTranscriptItem;
  replay: RemoteTranscriptItem;
  expectedImages?: MessageImage[];
  expectedNames?: string[];
}

const PNG_A: MessageImage = { name: 'shot.png', media_type: 'image/png', data: 'AQ==' };
const JPEG_A: MessageImage = { name: 'photo.jpeg', media_type: 'image/jpeg', data: 'Ag==' };
const JPG_A: MessageImage = { name: 'scan.jpg', media_type: 'image/jpeg', data: 'Aw==' };
const WEBP_A: MessageImage = { name: 'frame.webp', media_type: 'image/webp', data: 'BA==' };
const GIF_A: MessageImage = { name: 'clip.gif', media_type: 'image/gif', data: 'BQ==' };
const PNG_B: MessageImage = { name: 'second.png', media_type: 'image/png', data: 'Bg==' };

function codexDesktopText(
  files: Array<{ name: string; path: string }>,
  options: { crlf?: boolean; forCodex?: boolean } = {},
): string {
  const sep = options.crlf ? '\r\n' : '\n';
  const heading = options.forCodex ? '## My request for Codex:' : '## My request:';
  const lines = ['# Files mentioned by the user:'];
  for (const file of files) {
    lines.push(`## ${file.name}: ${file.path}`, 'Image attachment: true');
  }
  lines.push(heading);
  files.forEach((file, idx) => {
    lines.push(`<image name=[Image #${idx + 1}] path="${file.path}">`, '</image>');
  });
  return lines.join(sep);
}

const BASE_CASES: ReplayCase[] = [
  {
    label: 'remote PNG header vs inline replay',
    snapshot: { id: 'hist:1', kind: 'user', text: '[附件 shot.png: image/png (已保存至本地临时路径: /tmp/shot.png)]' },
    replay: { id: 'cmd-1', kind: 'user', turnId: 'turn-1', text: '', images: [PNG_A] },
    expectedImages: [PNG_A],
    expectedNames: ['shot.png'],
  },
  {
    label: 'remote JPEG header vs inline replay',
    snapshot: { id: 'hist:2', kind: 'user', text: '[附件 photo.jpeg: image/jpeg (已保存至本地临时路径: /tmp/photo.jpeg)]' },
    replay: { id: 'cmd-2', kind: 'user', turnId: 'turn-2', text: '', images: [JPEG_A] },
    expectedImages: [JPEG_A],
    expectedNames: ['photo.jpeg'],
  },
  {
    label: 'remote JPG header vs inline replay',
    snapshot: { id: 'hist:3', kind: 'user', text: '[附件 scan.jpg: image/jpg (已保存至本地临时路径: /tmp/scan.jpg)]' },
    replay: { id: 'cmd-3', kind: 'user', turnId: 'turn-3', text: '', images: [JPG_A] },
    expectedImages: [JPG_A],
    expectedNames: ['scan.jpg'],
  },
  {
    label: 'remote WebP header vs inline replay',
    snapshot: { id: 'hist:4', kind: 'user', text: '[附件 frame.webp: image/webp (已保存至本地临时路径: /tmp/frame.webp)]' },
    replay: { id: 'cmd-4', kind: 'user', turnId: 'turn-4', text: '', images: [WEBP_A] },
    expectedImages: [WEBP_A],
    expectedNames: ['frame.webp'],
  },
  {
    label: 'remote GIF header vs inline replay',
    snapshot: { id: 'hist:5', kind: 'user', text: '[附件 clip.gif: image/gif (已保存至本地临时路径: /tmp/clip.gif)]' },
    replay: { id: 'cmd-5', kind: 'user', turnId: 'turn-5', text: '', images: [GIF_A] },
    expectedImages: [GIF_A],
    expectedNames: ['clip.gif'],
  },
  {
    label: 'multi-image remote headers with CRLF vs inline replay',
    snapshot: {
      id: 'hist:6',
      kind: 'user',
      text: [
        '[附件 shot.png: image/png (已保存至本地临时路径: /tmp/shot.png)]',
        '[附件 second.png: image/png (已保存至本地临时路径: /tmp/second.png)]',
      ].join('\r\n'),
    },
    replay: { id: 'cmd-6', kind: 'user', turnId: 'turn-6', text: '', images: [PNG_A, PNG_B] },
    expectedImages: [PNG_A, PNG_B],
    expectedNames: ['shot.png', 'second.png'],
  },
  {
    label: 'Windows path remote header with CRLF vs inline replay',
    snapshot: {
      id: 'hist:7',
      kind: 'user',
      text: '[附件 shot.png: image/png (已保存至本地临时路径: C:\\Users\\Tanner\\AppData\\Local\\Temp\\shot.png)]\r\n',
    },
    replay: { id: 'cmd-7', kind: 'user', turnId: 'turn-7', text: '', images: [PNG_A] },
    expectedImages: [PNG_A],
    expectedNames: ['shot.png'],
  },
  {
    label: 'attachment label format vs inline replay',
    snapshot: { id: 'hist:8', kind: 'user', text: '[附件: shot.png] [附件: frame.webp]' },
    replay: { id: 'cmd-8', kind: 'user', turnId: 'turn-8', text: '', images: [PNG_A, WEBP_A] },
    expectedImages: [PNG_A, WEBP_A],
    expectedNames: ['shot.png', 'frame.webp'],
  },
  {
    label: 'Codex Desktop single-image header (Windows path + CRLF) vs inline replay',
    snapshot: {
      id: 'hist:9',
      kind: 'user',
      text: codexDesktopText([{ name: 'shot.png', path: 'C:\\Temp\\Clipboard\\shot.png' }], { crlf: true }),
    },
    replay: { id: 'cmd-9', kind: 'user', turnId: 'turn-9', text: '', images: [PNG_A] },
    expectedImages: [PNG_A],
    expectedNames: ['shot.png'],
  },
  {
    label: 'Codex Desktop multi-image header (for Codex) vs inline replay',
    snapshot: {
      id: 'hist:10',
      kind: 'user',
      text: codexDesktopText(
        [
          { name: 'shot.png', path: '/Users/Tanner/Desktop/shot.png' },
          { name: 'second.png', path: '/Users/Tanner/Desktop/second.png' },
        ],
        { forCodex: true },
      ),
    },
    replay: { id: 'cmd-10', kind: 'user', turnId: 'turn-10', text: '', images: [PNG_A, PNG_B] },
    expectedImages: [PNG_A, PNG_B],
    expectedNames: ['shot.png', 'second.png'],
  },
];

function makeSendImageCommand(clientCmdId: string, image: MessageImage, turnId?: string): RemoteCommandRecord {
  return {
    command: {
      client_cmd_id: clientCmdId,
      hub_session_id: 'hub-1',
      command: {
        action: 'send_prompt',
        text: '',
        attachments: [
          {
            name: image.name ?? 'image.png',
            media_type: image.media_type,
            encoding: 'base64',
            data: image.data,
          },
        ],
      },
    },
    receipt: {
      status: 'accepted',
      ...(turnId ? { result: { turn: { id: turnId } } } : {}),
    },
  } as RemoteCommandRecord;
}

describe('image-only user prompt replay deduplication', () => {
  it('deduplicates all 20 snapshot->replay and reverse-order image-only cases (0/20 duplicates)', () => {
    const directionalCases = BASE_CASES.flatMap(entry => [
      { name: `snapshot->replay: ${entry.label}`, pair: [entry.snapshot, entry.replay], entry },
      { name: `replay->snapshot: ${entry.label}`, pair: [entry.replay, entry.snapshot], entry },
    ]);
    expect(directionalCases).toHaveLength(20);

    let duplicateCount = 0;
    for (const { pair, entry } of directionalCases) {
      const merged = dedupeAdjacentReplayUserItems(pair);
      if (merged.length !== 1) duplicateCount += 1;
      expect(merged).toHaveLength(1);
      expect(merged[0]?.turnId).toBe(entry.replay.turnId);
      expect(merged[0]?.images).toEqual(entry.expectedImages);
      if (entry.expectedNames) {
        expect(codexDisplayItem(entry.snapshot).imageNames).toEqual(entry.expectedNames);
      }
    }
    expect(duplicateCount).toBe(0);
  });

  it('extracts sanitized Codex Desktop imageNames without leaking local clipboard paths into rendered HTML', () => {
    const text = codexDesktopText(
      [
        { name: 'first.png', path: 'C:\\Users\\Tanner\\Clipboard\\first.png' },
        { name: 'second.webp', path: '/private/var/folders/tmp/second.webp' },
      ],
      { crlf: true, forCodex: true },
    );
    const display = codexDisplayItem({ id: 'desktop-only', kind: 'user', text });
    expect(display.text).toBe('');
    expect(display.imageNames).toEqual(['first.png', 'second.webp']);
    expect(display.missingImageCount).toBe(2);

    const html = renderToStaticMarkup(
      createElement(AgentHubMessageCard, {
        item: { ...display, kind: 'user' },
        agent: 'codex',
        runnerLabel: 'PC',
        imageNames: display.imageNames,
        missingImageCount: display.missingImageCount,
      }),
    );
    expect(html).toContain('first.png · second.webp');
    expect(html).not.toContain('Clipboard');
    expect(html).not.toContain('/private/var');
    expect(html).not.toContain('C:\\');
  });

  it('keeps distinct consecutive image-only prompts separate (different names or different payloads)', () => {
    const differentNames = dedupeAdjacentReplayUserItems([
      { id: 'u1', kind: 'user', text: codexDesktopText([{ name: 'first.png', path: 'C:/Temp/first.png' }]) },
      { id: 'u2', kind: 'user', text: codexDesktopText([{ name: 'second.png', path: 'C:/Temp/second.png' }]) },
    ]);
    expect(differentNames).toHaveLength(2);

    const sameNameDifferentPayload = dedupeAdjacentReplayUserItems([
      { id: 'u3', kind: 'user', text: '', images: [{ name: 'image.png', media_type: 'image/png', data: 'AQ==' }] },
      { id: 'u4', kind: 'user', text: '', images: [{ name: 'image.png', media_type: 'image/png', data: 'Ag==' }] },
    ]);
    expect(sameNameDifferentPayload).toHaveLength(2);

    const unnamedDifferentPayload = dedupeAdjacentReplayUserItems([
      { id: 'u5', kind: 'user', text: '', images: [{ media_type: 'image/png', data: 'AQ==' }] },
      { id: 'u6', kind: 'user', text: '', images: [{ media_type: 'image/png', data: 'Ag==' }] },
    ]);
    expect(unnamedDifferentPayload).toHaveLength(2);
  });

  it('preserves intentional repeated image-only commands with distinct client_cmd_id values', () => {
    const commands = [
      makeSendImageCommand('cmd-repeat-1', PNG_A),
      makeSendImageCommand('cmd-repeat-2', PNG_A),
    ];
    const items: RemoteTranscriptItem[] = [
      { id: 'hist:r1', kind: 'user', text: '[附件 shot.png: image/png (已保存至本地临时路径: /tmp/shot.png)]' },
      { id: 'cmd-repeat-1', kind: 'user', text: '', images: [PNG_A] },
      { id: 'cmd-repeat-2', kind: 'user', text: '', images: [PNG_A] },
    ];
    const result = dedupeAdjacentReplayUserItems(items, commands);
    expect(result).toHaveLength(2);
  });

  it('never collapses empty non-image user items', () => {
    const items: RemoteTranscriptItem[] = [
      { id: 'empty-1', kind: 'user', text: '' },
      { id: 'empty-2', kind: 'user', text: '   ' },
    ];
    const result = dedupeAdjacentReplayUserItems(items);
    expect(result).toHaveLength(2);
  });
});
