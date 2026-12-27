import { describe, expect, test } from 'bun:test';
import { activeMentionIds, activeMentions, bodyHasMention, pruneMentions } from '../mentionAt';

describe('mentionAt activeMentions & activeMentionIds', () => {
  test('matches longest names first on non-overlapping spans so @Alex Chen does not match removed @Alex', () => {
    const alex = { id: 'u-alex', displayName: 'Alex' };
    const alexChen = { id: 'u-alex-chen', displayName: 'Alex Chen' };

    expect(activeMentions('Hello @Alex Chen please review', [alex, alexChen])).toEqual([alexChen]);
    expect(activeMentionIds('Hello @Alex Chen please review', [alex, alexChen])).toEqual(['u-alex-chen']);
    expect(pruneMentions('Hello @Alex Chen please review', [alex, alexChen])).toEqual([alexChen]);

    // When both stand on distinct non-overlapping spans, both remain active.
    expect(activeMentionIds('Ask @Alex and @Alex Chen', [alex, alexChen])).toEqual(['u-alex', 'u-alex-chen']);
  });

  test('keeps two distinct people who share the exact same displayName', () => {
    const first = { id: 'u-1', displayName: 'Alex Chen' };
    const second = { id: 'u-2', displayName: 'Alex Chen' };
    expect(activeMentions('Ping @Alex Chen', [first, second])).toEqual([first, second]);
    expect(activeMentionIds('Ping @Alex Chen', [first, second])).toEqual(['u-1', 'u-2']);
  });

  test('drops removed names and empties cleanly on empty text or embedded addresses', () => {
    const alex = { id: 'u-alex', displayName: 'Alex' };
    const chris = { id: 'u-chris', displayName: 'Chris Walker' };
    expect(activeMentions('', [alex])).toEqual([]);
    expect(pruneMentions('', [alex])).toEqual([]);
    expect(activeMentions('No mentions here', [alex])).toEqual([]);
    expect(pruneMentions('No mentions here', [alex])).toEqual([]);
    expect(activeMentions('email@Alex.com and @Alexander', [alex])).toEqual([]);
    expect(bodyHasMention('Hello @Alex!', 'Alex')).toBe(true);
    expect(bodyHasMention('Hello @Alexander', 'Alex')).toBe(false);

    // Typing a new `@Jor` directly in front of `@Chris Walker` keeps Chris in the draft until sent.
    expect(pruneMentions('@Jor@Chris Walker ', [chris])).toEqual([chris]);
  });
});
