import { describe, expect, it } from 'bun:test';
import { needsHold, startHold } from '../homeHold';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('touch long press', () => {
  it('only fingers wait', () => {
    expect(needsHold('touch')).toBe(true);
    expect(needsHold('mouse')).toBe(false);
    expect(needsHold('pen')).toBe(false);
  });
  it('arms after the press stays put', async () => {
    let armed = 0;
    const h = startHold(10, 10, () => armed++, 20);
    h.move(13, 12);
    await wait(40);
    expect(h.state).toBe('armed');
    expect(armed).toBe(1);
  });
  it('is cancelled, and never arms, when the finger moves past 8 px first', async () => {
    let armed = 0;
    const h = startHold(10, 10, () => armed++, 20);
    expect(h.move(10, 19)).toBe('cancelled');
    await wait(40);
    expect(armed).toBe(0);
  });
  it('is cancelled by a lift', async () => {
    let armed = 0;
    const h = startHold(0, 0, () => armed++, 20);
    h.cancel();
    await wait(40);
    expect(armed).toBe(0);
  });
});
