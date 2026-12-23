import { describe, expect, it } from 'bun:test';
import { Minus } from 'lucide-react';
import { filterItems } from '../filterItems';
import { slashAt } from '../slashAt';

describe('what opens the list', () => {
  it('is a slash at the start of a block or after a space', () => {
    expect(slashAt('/')).toEqual({ start: 0, query: '' });
    expect(slashAt('Ask /hea')).toEqual({ start: 4, query: 'hea' });
    expect(slashAt('line\n/')).toEqual({ start: 5, query: '' });
    expect(slashAt('/heading 2')).toEqual({ start: 0, query: 'heading 2' });
  });

  it.each(['12/24', 'and/or', 'http://example.com', 'see /usr/bin', '/ ', 'a /  b', 'x/', '\ufffc/', '//', '/two  spaces'])(
    'is not in %j',
    (before) => expect(slashAt(before)).toBeNull(),
  );
});

describe('the filter', () => {
  const item = (label: string, ...keywords: string[]) => ({
    id: label,
    label,
    keywords,
    icon: Minus,
    group: 'insert' as const,
  });
  const items = [item('Numbered list', 'ordered'), item('Divider', 'line', 'rule'), item('Line chart'), item('Outline')];
  const labels = (query: string) => filterItems(items, query).map((one) => one.label);

  it('keeps everything for no word, in the order given', () => {
    expect(labels('')).toEqual(['Numbered list', 'Divider', 'Line chart', 'Outline']);
  });

  it('matches label and keywords without regard to case, what starts with the word first', () => {
    expect(labels('LINE')).toEqual(['Divider', 'Line chart', 'Outline']);
    expect(labels('ordered')).toEqual(['Numbered list']);
    expect(labels('list')).toEqual(['Numbered list']);
    expect(labels('nothing')).toEqual([]);
  });
});
