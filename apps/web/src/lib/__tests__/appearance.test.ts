import { describe, expect, it } from 'bun:test';
import { appearanceChanges, firstEmoji, isEmoji, isIconName } from '../appearance';

describe('appearance', () => {
  it('takes icon names and single emoji, and nothing else', () => {
    for (const name of ['rocket', 'chart-column', 'building-2']) expect(isIconName(name)).toBe(true);
    for (const name of ['', 'Rocket', '2fast', 'a b', 'x'.repeat(41)]) expect(isIconName(name)).toBe(false);
    for (const emoji of ['🚀', '👩‍💻', '⚖️', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '🇮🇩']) expect(isEmoji(emoji)).toBe(true);
    for (const text of ['', 'a', '🚀x', '7', '\u200d']) expect(isEmoji(text)).toBe(false);
  });

  it('finds one whole emoji in pasted text', () => {
    expect(firstEmoji('our team 👩‍💻🚀')).toBe('👩‍💻');
    expect(firstEmoji('rocket')).toBeNull();
  });

  it('sends only what changed, and nothing for an untouched new form', () => {
    expect(appearanceChanges({ icon: null, color: null })).toEqual({});
    expect(appearanceChanges({ icon: 'rocket', color: null })).toEqual({ icon: 'rocket' });
    expect(appearanceChanges({ icon: null, color: 'blue' }, { icon: 'rocket', color: 'blue' })).toEqual({ icon: null });
  });
});
