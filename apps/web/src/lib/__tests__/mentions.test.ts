import { describe, expect, it } from 'bun:test';
import { mentionsName } from '../mentions';

describe('mentionsName', () => {
  it('matches the name as a whole word, in any case and next to punctuation', () => {
    expect(mentionsName('@alex can you check?', 'alex')).toBe(true);
    expect(mentionsName('Thanks @Alex, merged', 'alex')).toBe(true);
    expect(mentionsName('ping (@alex)', 'Alex')).toBe(true);
    expect(mentionsName('done, @alex.', 'alex')).toBe(true);
  });

  it('does not match a longer name or an address', () => {
    expect(mentionsName('@alexander can you check?', 'alex')).toBe(false);
    expect(mentionsName('mail sam@alex.dev', 'alex')).toBe(false);
    expect(mentionsName('@alex_bot ran', 'alex')).toBe(false);
    expect(mentionsName('@alexé', 'alex')).toBe(false);
  });

  it('treats the name literally and ignores an empty one', () => {
    expect(mentionsName('@a.b here', 'a.b')).toBe(true);
    expect(mentionsName('@axb here', 'a.b')).toBe(false);
    expect(mentionsName('@ anyone', '')).toBe(false);
  });
});
