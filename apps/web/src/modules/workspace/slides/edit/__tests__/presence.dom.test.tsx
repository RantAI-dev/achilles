import { describe, expect, it } from 'bun:test';
import { emu } from '../../stage/__tests__/slideFixtures';
import { a, b, mount } from './overlayHarness';

const outlines = (ui: ReturnType<typeof mount>) =>
  [...ui.container.querySelectorAll<HTMLElement>('[data-peer]')].map((node) => [node.dataset.peer, node.style.left, node.style.top, node.textContent]);

describe('the selections of others', () => {
  it('outlines their boxes in their tone, the name once', () => {
    const ui = mount([a, b], { peers: [{ id: 'u2', name: 'Rina Wijaya', tone: 1, ids: ['a', 'b', 'gone'] }] });
    expect(outlines(ui)).toEqual([
      ['u2', '10px', '20px', 'Rina Wijaya'],
      ['u2', '400px', '300px', ''],
    ]);
    expect(ui.find('[data-peer]')!.className).toContain('cal-tone-orange');
  });

  it('follows their boxes while they drag them', () => {
    const frames = { a: { frame: [emu(100), emu(120), emu(200), emu(100)] as const, rot: 0, flip: null } };
    const ui = mount([a, b], { peers: [{ id: 'u2', name: 'Rina Wijaya', tone: 6, ids: ['a'], frames }] });
    expect(outlines(ui)).toEqual([['u2', '100px', '120px', 'Rina Wijaya']]);
    expect(ui.find('[data-peer]')!.className).toContain('cal-tone-blue');
  });
});

describe('a box whose text is edited', () => {
  it('lets the pointer through to the editor under the overlay', () => {
    const ui = mount([a, b], { selection: ['a'] });
    expect(ui.root.style.clipPath).toBe('');
    ui.change({ editing: 'a' });
    expect(ui.root.style.clipPath).toStartWith('path(evenodd,');
    expect(ui.root.style.clipPath).toContain('M10 20L210 20L210 120L10 120Z');
    ui.change({ editing: null });
    expect(ui.root.style.clipPath).toBe('');
  });
});
