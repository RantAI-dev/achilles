import { describe, expect, it } from 'bun:test';
import { getInitials } from '../initials';

describe('getInitials', () => {
  it('is the first letters of the first two words', () => {
    expect(getInitials('Samuel Robert Sidabalok')).toBe('SR');
    expect(getInitials('Alice Chen')).toBe('AC');
  });

  it('is the first letter for a single word and the fallback for an empty name', () => {
    expect(getInitials('ada')).toBe('A');
    expect(getInitials('   ')).toBe('?');
    expect(getInitials('', 'Z')).toBe('Z');
  });
});
