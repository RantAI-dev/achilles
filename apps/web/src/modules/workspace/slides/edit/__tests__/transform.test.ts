import { describe, expect, it } from 'bun:test';
import type { Frame } from '../../deck';
import { center, corners, turned, type Point } from '../geometry';
import { HANDLES, move, resize, rotate, type Handle, type Item } from '../transform';

const item = (id: string, frame: Frame, over: Partial<Item> = {}): Item => ({ id, frame, rot: 0, flipH: false, flipV: false, turns: true, ...over });
const still = { keepRatio: false, fromCentre: false };
const quarter = 90 * 60_000;
const one = (places: ReturnType<typeof resize>) => places.a;
const whole = (points: readonly Point[]) => points.map((point) => point.map((value) => Math.round(value) || 0));

describe('move', () => {
  const two = [item('a', [100, 200, 50, 40]), item('b', [300, 200, 10, 10], { rot: quarter, flipV: true })];

  it('moves every box by the same whole amount, keeping turn and flip', () => {
    expect(move(two, [10.4, -20.6]).places).toEqual({
      a: { frame: [110, 179, 50, 40], rot: 0, flip: null },
      b: { frame: [310, 179, 10, 10], rot: quarter, flip: 'v' },
    });
  });

  it('keeps the axis moved furthest', () => {
    expect(move(two, [30, -20], { axis: true }).places.a.frame).toEqual([130, 200, 50, 40]);
    expect(move(two, [3, -20], { axis: true }).places.a.frame).toEqual([100, 180, 50, 40]);
  });

  it('takes the correction of the guides on the axes that may move, for the bounds of all', () => {
    const seen: Frame[] = [];
    const guides = (moving: Frame) => {
      seen.push(moving);
      return { dx: 5, dy: 7, lines: [{ axis: 'x' as const, x1: 0, y1: 0, x2: 0, y2: 1, gap: false }, { axis: 'y' as const, x1: 0, y1: 0, x2: 1, y2: 0, gap: false }] };
    };
    expect(move(two, [10, 0], { guides }).places.a.frame).toEqual([115, 207, 50, 40]);
    expect(seen).toEqual([[110, 200, 210, 40]]);
    const locked = move(two, [10, 1], { axis: true, guides });
    expect(locked.places.a.frame).toEqual([115, 200, 50, 40]);
    expect(locked.lines.map((line) => line.axis)).toEqual(['x']);
  });

  it('stays inside the ranges of the deck', () => {
    expect(move([item('a', [51_206_000, -51_206_000, 1, 1])], [9_000, -9_000]).places.a.frame).toEqual([51_206_400, -51_206_400, 1, 1]);
  });
});

describe('resize of one box', () => {
  const start = [item('a', [100, 100, 200, 100])];

  it('drags a corner or an edge, the opposite one staying', () => {
    expect(one(resize(start, 'se', [20, 30], still))).toEqual({ frame: [100, 100, 220, 130], rot: 0, flip: null });
    expect(one(resize(start, 'nw', [20, 30], still)).frame).toEqual([120, 130, 180, 70]);
    expect(one(resize(start, 'e', [20, 30], still)).frame).toEqual([100, 100, 220, 100]);
    expect(one(resize(start, 'n', [20, 30], still)).frame).toEqual([100, 130, 200, 70]);
  });

  it('flips past the other side', () => {
    expect(one(resize(start, 'e', [-250, 0], still))).toEqual({ frame: [50, 100, 50, 100], rot: 0, flip: 'h' });
    expect(one(resize(start, 'se', [-250, -150], still))).toEqual({ frame: [50, 50, 50, 50], rot: 0, flip: 'hv' });
    expect(one(resize([item('a', [100, 100, 200, 100], { flipH: true })], 'w', [250, 0], still)).flip).toBeNull();
  });

  it('keeps the ratio, by the side drawn out furthest', () => {
    const ratio = { keepRatio: true, fromCentre: false };
    expect(one(resize(start, 'se', [100, 10], ratio)).frame).toEqual([100, 100, 300, 150]);
    expect(one(resize(start, 'nw', [-10, -100], ratio)).frame).toEqual([-100, 0, 400, 200]);
    // From an edge the other side grows about its middle.
    expect(one(resize(start, 'e', [100, 0], ratio)).frame).toEqual([100, 75, 300, 150]);
  });

  it('sizes about the middle', () => {
    expect(one(resize(start, 'se', [20, 30], { keepRatio: false, fromCentre: true })).frame).toEqual([80, 70, 240, 160]);
  });

  it('keeps the opposite corner of a turned box where it is', () => {
    const turnedStart = item('a', [100, 100, 200, 100], { rot: 30 * 60_000 });
    const before = corners(turnedStart.frame, turnedStart.rot);
    const after = one(resize([turnedStart], 'se', [40, 70], still));
    const now = corners(after.frame, after.rot);
    expect(Math.hypot(now[0][0] - before[0][0], now[0][1] - before[0][1]) <= 1).toBe(true);
    expect(Math.hypot(now[2][0] - before[2][0] - 40, now[2][1] - before[2][1] - 70) <= 2).toBe(true);
  });

  it('gives the start again when sized there and back, or with the ratio kept holds it and the fixed point', () => {
    let seed = 7;
    const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const between = (low: number, high: number) => Math.round(low + random() * (high - low));
    const handles: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    const flipOf = (h: boolean, v: boolean) => (h && v ? 'hv' : h ? 'h' : v ? 'v' : null);
    let [free, held] = [0, 0];
    for (let i = 0; i < 3000; i += 1) {
      const from = item('a', [between(-9e6, 9e6), between(-9e6, 9e6), between(100, 5e6), between(100, 5e6)], {
        rot: random() < 0.5 ? 0 : between(0, 21_599_999),
        flipH: random() < 0.5,
        flipV: random() < 0.5,
      });
      const handle = handles[between(0, 7)];
      const by: Point = [between(-9e6, 9e6), between(-9e6, 9e6)];
      const options = { keepRatio: random() < 0.4, fromCentre: random() < 0.3 };
      const there = one(resize([from], handle, by, options));
      const [, , w, h] = from.frame;
      const [, , width, height] = there.frame;
      // A side cut at the end of the deck's range holds no ratio and gives nothing back.
      if (width < 2 || height < 2 || width === 51_206_400 || height === 51_206_400) continue;
      const flips = [there.flip?.includes('h') ?? false, there.flip?.includes('v') ?? false];
      const crossed = [flips[0] !== from.flipH, flips[1] !== from.flipV];
      // The side crosses over exactly when the handle is dragged past the one opposite.
      const [across, down] = HANDLES[handle];
      const [dx, dy] = turned(by, [0, 0], -from.rot);
      const both = options.fromCentre ? 2 : 1;
      expect([i, there.rot, ...crossed]).toEqual([i, from.rot, w + across * dx * both < 0, h + down * dy * both < 0]);
      if (options.keepRatio) {
        held += 1;
        // Each side is rounded to a whole unit.
        expect([i, Math.abs(width * h - height * w) <= (w + h) / 2 + 1]).toEqual([i, true]);
        // The opposite corner, or the middle of the opposite side; past it, that lies on the other hand.
        const fixed = (frame: Frame, signs: readonly number[]) => {
          const [cx, cy] = center(frame);
          if (options.fromCentre) return [cx, cy] as const;
          return turned([cx - (across * frame[2] * signs[0]) / 2, cy - (down * frame[3] * signs[1]) / 2], [cx, cy], from.rot);
        };
        const [was, is] = [fixed(from.frame, [1, 1]), fixed(there.frame, crossed.map((over) => (over ? -1 : 1)))];
        expect([i, Math.hypot(is[0] - was[0], is[1] - was[1]) <= 1.5]).toEqual([i, true]);
        continue;
      }
      free += 1;
      // A side that crossed over is now held by the handle of the other side.
      const mirrored = handle
        .replace(/[ew]/, (side) => (crossed[0] ? (side === 'e' ? 'w' : 'e') : side))
        .replace(/[ns]/, (side) => (crossed[1] ? (side === 'n' ? 's' : 'n') : side)) as Handle;
      const next = item('a', there.frame, { rot: there.rot, flipH: flips[0], flipV: flips[1] });
      const back = one(resize([next], mirrored, [-by[0], -by[1]], options));
      const off = back.frame.map((value, at) => Math.abs(value - from.frame[at]));
      expect([i, Math.max(...off) <= 1, back.rot, back.flip]).toEqual([i, true, from.rot, flipOf(from.flipH, from.flipV)]);
    }
    expect([free > 1500, held > 500]).toEqual([true, true]);
  });
});

describe('resize of several boxes', () => {
  const two = [item('a', [0, 0, 100, 100]), item('b', [300, 100, 100, 100], { rot: quarter })];

  it('scales their places and sizes within their common box', () => {
    expect(resize(two, 'se', [400, 200], still)).toEqual({
      a: { frame: [0, 0, 200, 200], rot: 0, flip: null },
      b: { frame: [600, 200, 200, 200], rot: quarter, flip: null },
    });
  });

  it('mirrors them when dragged past the other side, a turn the other way round', () => {
    expect(resize(two, 'e', [-800, 0], still)).toEqual({
      a: { frame: [-100, 0, 100, 100], rot: 0, flip: 'h' },
      b: { frame: [-400, 100, 100, 100], rot: 270 * 60_000, flip: 'h' },
    });
  });

  it('keeps the ratio of the common box', () => {
    expect(resize(two, 'se', [400, 0], { keepRatio: true, fromCentre: false }).a.frame).toEqual([0, 0, 200, 200]);
  });

  it('leaves a table its flip', () => {
    const table = [item('a', [0, 0, 100, 100], { turns: false })];
    expect(one(resize(table, 'e', [-250, 0], still))).toEqual({ frame: [-150, 0, 150, 100], rot: 0, flip: null });
  });
});

describe('rotate', () => {
  it('turns one box about its middle, in steps when asked', () => {
    const start = [item('a', [0, 0, 100, 50], { rot: 350 * 60_000 })];
    expect(one(rotate(start, 20 * 60_000))).toEqual({ frame: [0, 0, 100, 50], rot: 10 * 60_000, flip: null });
    expect(one(rotate(start, -13 * 60_000, { step: 15 * 60_000 })).rot).toBe(330 * 60_000);
  });

  it('turns several about their common middle', () => {
    const two = [item('a', [0, 0, 100, 100]), item('b', [200, 0, 100, 100])];
    expect(rotate(two, 92 * 60_000, { step: 15 * 60_000 })).toEqual({
      a: { frame: [100, -100, 100, 100], rot: quarter, flip: null },
      b: { frame: [100, 100, 100, 100], rot: quarter, flip: null },
    });
  });

  it('never turns a table, though it goes round with the rest', () => {
    const table = item('t', [200, 0, 100, 100], { turns: false });
    expect(rotate([table], quarter)).toEqual({});
    expect(rotate([item('a', [0, 0, 100, 100]), table], quarter).t).toEqual({ frame: [100, 100, 100, 100], rot: 0, flip: null });
  });
});
