import { describe, expect, test } from 'bun:test';
import { parseOptions } from '../options';
import { schedule } from '../schedule';
import { fitSteps, minutesOf, parseSteps, STEP_ORDER, timelineOf } from '../timeline';

describe('the schedule', () => {
  const slots = schedule(5, 2);

  test('spreads the noise pairs between the others', () => {
    expect(slots.map((s) => `${s.kind} ${s.no}`)).toEqual([
      'main 1', 'main 2', 'noise 1', 'main 3', 'noise 2', 'main 4', 'main 5',
    ]);
    expect(schedule(1, 0)).toHaveLength(1);
  });

  test('swaps cores and start order with every pair', () => {
    expect(slots.map((s) => s.cores.a)).toEqual(['0-3', '4-7', '0-3', '4-7', '0-3', '4-7', '0-3']);
    expect(slots.map((s) => s.first)).toEqual(['a', 'b', 'a', 'b', 'a', 'b', 'a']);
    for (const slot of slots) expect(slot.cores.b).toBe(slot.cores.a === '0-3' ? '4-7' : '0-3');
  });
});

describe('the timeline', () => {
  test('has the times of the plan and a clean part after each fault', () => {
    expect(timelineOf(['rate400', 'cut']).map((p) => `${p.label}=${p.step}:${p.seconds}`)).toEqual([
      'clean=clean:50', 'rate400=rate400:40', 'clean after rate400=clean:70', 'cut=cut:20', 'clean after cut=clean:30',
    ]);
  });

  test('puts the steps in the order in which they are wanted', () => {
    expect(parseSteps('cut,rate400 jitter')).toEqual(['rate400', 'jitter', 'cut']);
    expect(() => parseSteps('rate500')).toThrow('unknown step "rate500"');
  });

  test('gives up steps from the end until the pairs fit', () => {
    const all = minutesOf(STEP_ORDER, 7);
    expect(fitSteps(STEP_ORDER, 7, all)).toEqual({ kept: [...STEP_ORDER], dropped: [] });
    const two = minutesOf(['rate400', 'rate600'], 7);
    expect(fitSteps(STEP_ORDER, 7, two)).toEqual({
      kept: ['rate400', 'rate600'],
      dropped: ['jitter', 'loss10', 'cut', 'bunched', 'tcponly'],
    });
    // One step less fits when the time is a little short, and the pairs stay.
    expect(fitSteps(STEP_ORDER, 7, two - 0.1).kept).toEqual(['rate400']);
    expect(() => fitSteps(STEP_ORDER, 7, 5)).toThrow('7 pairs with rate400 alone take');
  });
});

describe('the command line', () => {
  const both = ['--reference', 'a.json', '--candidate', 'b.json'];

  test('counts five pairs and two noise pairs', () => {
    const options = parseOptions(both);
    expect([options.pairs, options.noisePairs, options.steps.length, options.browser]).toEqual([5, 2, 7, 'chrome']);
  });

  test('makes a quick run one pair of the asked steps', () => {
    const options = parseOptions([...both, '--quick', '--steps', 'rate400']);
    expect([options.pairs, options.noisePairs, options.steps]).toEqual([1, 0, ['rate400']]);
    expect(() => parseOptions([...both, '--quick', '--pairs', '3'])).toThrow('--quick');
  });

  test('counts the noise pairs when it fits steps into the minutes', () => {
    const minutes = String(minutesOf(['rate400', 'rate600'], 5));
    expect(parseOptions([...both, '--minutes', minutes, '--noise-pairs', '0']).steps).toEqual(['rate400', 'rate600']);
    const withNoise = parseOptions([...both, '--minutes', minutes]);
    expect([withNoise.steps, withNoise.dropped.length, withNoise.pairs]).toEqual([['rate400'], 6, 5]);
  });

  test('gives each server one core, or more when asked, and leaves one for the browsers', () => {
    expect(parseOptions(both).serverCores).toBe(1);
    expect(parseOptions([...both, '--server-cores', '3']).serverCores).toBe(3);
    expect(() => parseOptions([...both, '--server-cores', '4'])).toThrow('--server-cores is at most 3');
    expect(() => parseOptions([...both, '--server-cores', '0'])).toThrow('--server-cores');
  });

  test('refuses what it can not run', () => {
    expect(() => parseOptions(['--reference', 'a.json'])).toThrow('--candidate');
    expect(() => parseOptions([...both, '--browser', 'safari'])).toThrow('--browser');
    expect(() => parseOptions([...both, '--pairs', '2.5'])).toThrow('--pairs');
  });
});
