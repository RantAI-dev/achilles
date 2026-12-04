import { describe, expect, it } from 'bun:test';
import { hasMentionAllInText } from '../mentionHelpers';

describe('mentionHelpers', () => {
  it('detects @all only as a mention token', () => {
    expect(hasMentionAllInText('Hi @all, please review')).toBe(true);
    expect(hasMentionAllInText('Email me@all.example.com')).toBe(false);
    expect(hasMentionAllInText('No mention here')).toBe(false);
  });});
