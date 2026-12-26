import { expect, it } from 'vitest';
import { deriveBranchPreview, type SessionTreeEntry } from '@osmat/protocol';

it('does not split a Unicode surrogate pair at the preview boundary', () => {
  const preview = (content: string) => deriveBranchPreview([{id: 'a', parentId: null, timestamp: '2026-01-01T00:00:00Z', kind: 'assistant', harnessMode: 'pi-sovereign', content} as SessionTreeEntry]);
  expect(preview('a'.repeat(139) + '😀')).toBe('a'.repeat(139));
  expect(preview('a'.repeat(138) + '😀')).toBe('a'.repeat(138) + '😀');
  expect(preview('a'.repeat(141))).toBe('a'.repeat(140));
});
