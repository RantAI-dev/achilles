import { expect, test } from 'bun:test';
import { type Hidden, pictureHole } from '../hide';

test('a hole in the pictures is as long as asked, to half the time between two pictures', () => {
  for (const apart of [33.3, 66.7, 100]) {
    const holes: Hidden[] = [];
    const hole = pictureHole((made) => holes.push(made));
    const counted: number[] = [];
    for (let i = 0; i < 100; i++) {
      if (i === 20) hole.ask(1000);
      if (!hole.hides(i * apart)) counted.push(i * apart);
    }
    const gaps = counted.slice(1).map((t, i) => t - counted[i]!);
    const longest = Math.max(...gaps);
    expect(Math.abs(longest - 1000)).toBeLessThanOrEqual(apart / 2 + 0.1);
    expect(gaps.filter((gap) => gap > apart + 0.1)).toHaveLength(1);
    expect(holes).toHaveLength(1);
    expect(holes[0]!.after - holes[0]!.before).toBe(longest);
  }
});
