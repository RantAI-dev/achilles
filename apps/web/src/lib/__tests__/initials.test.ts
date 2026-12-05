import { describe, expect, it } from 'bun:test';
import { getInitials, groupInitials } from '../initials';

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

describe('groupInitials', () => {
  it('is two letters for a single word, first letters of two words, and GR when empty', () => {
    expect(groupInitials('General')).toBe('GE');
    expect(groupInitials('Product Team')).toBe('PT');
    expect(groupInitials('design-team')).toBe('DT');
    expect(groupInitials('#Operations')).toBe('OP');
    expect(groupInitials('   ')).toBe('GR');
  });
});
