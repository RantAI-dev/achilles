import { describe, expect, it } from 'bun:test';
import { hasMentionAllInText, mentionRanges, pruneMentions } from '../mentionHelpers';

const ALEX = '0193b2c4-0000-7000-8000-0000000000a1';
const ALEX_MORGAN = '0193b2c4-0000-7000-8000-0000000000b2';
const SAM = '0193b2c4-0000-7000-8000-0000000000c3';

describe('mentionHelpers', () => {
  it('prunes removed mentions and keeps remaining ids in pick order deduplicated', () => {
    const picked = [
      { userId: ALEX_MORGAN, displayName: 'Bob Lee' },
      { userId: SAM, displayName: 'Alice' },
      { userId: ALEX_MORGAN, displayName: 'Bob Lee' },
      { userId: '0193b2c4-0000-7000-8000-0000000000d4', displayName: 'Cara' },
    ];
    expect(pruneMentions('Hey @Alice and @Bob Lee, check this', picked)).toEqual([
      ALEX_MORGAN,
      SAM,
    ]);
    expect(pruneMentions('Hey team', picked)).toEqual([]);
  });

  it('detects @all only as a mention token', () => {
    expect(hasMentionAllInText('Hi @all, please review')).toBe(true);
    expect(hasMentionAllInText('Email me@all.example.com')).toBe(false);
    expect(hasMentionAllInText('No mention here')).toBe(false);
  });

  it('computes sorted non-overlapping ranges preferring longest names first', () => {
    const names: Record<string, string> = {
      [ALEX]: 'Alex',
      [ALEX_MORGAN]: 'Alex Morgan',
      [SAM]: 'Sam Rivera',
    };
    const nameOf = (id: string) => names[id] ?? null;

    expect(
      mentionRanges(
        '@Alex Morgan and @Alex and @all and @Sam Rivera',
        [ALEX, ALEX_MORGAN],
        true,
        nameOf
      )
    ).toEqual([
      { start: 0, end: 12, userId: ALEX_MORGAN },
      { start: 17, end: 22, userId: ALEX },
      { start: 27, end: 31, userId: null },
    ]);
  });
});
