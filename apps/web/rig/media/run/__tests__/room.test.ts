import { describe, expect, test } from 'bun:test';
import type { RigEvent } from '../../types';
import { PEOPLE, SHAPED, watchedCameras } from '../cast';
import { missing } from '../room';
import { brokeTheRig } from '../run';

const seen = (viewer: string, from: string, saw: number | null): RigEvent => ({
  k: 'picture', t: 1, viewer, from, source: 'camera', stamp: saw === null ? null : 1, saw, width: 640, height: 360,
});
const heard = (viewer: string, from: string, symbols: number[]): RigEvent => ({
  k: 'tone', t: 1, viewer, from, source: 'microphone', hop: 10, symbols,
});

describe('a room of three', () => {
  test('is watched by everybody, the shaped person first', () => {
    const watched = watchedCameras(PEOPLE);
    expect(watched).toHaveLength(6);
    expect(watched.slice(0, 2).map(({ viewer }) => viewer)).toEqual([SHAPED, SHAPED]);
  });

  test('is complete when each sees the right strip and hears something of each', () => {
    const two = PEOPLE.slice(0, 2);
    const events = [seen('ana', 'ben', 2), seen('ben', 'ana', 1), heard('ana', 'ben', [-1, 4]), heard('ben', 'ana', [3])];
    expect(missing(events, two)).toEqual([]);
    expect(missing([...events.slice(1), seen('ana', 'ben', null), seen('ana', 'ben', 3)], two)).toEqual(['ana does not see ben']);
    expect(missing([...events.slice(0, 2), heard('ana', 'ben', [-1, -1]), events[3]!], two)).toEqual(['ana does not hear ben']);
  });
});

test('a run is void when the rig broke, not when the server did', () => {
  const broke = (reason: string) => brokeTheRig(reason, true);
  expect(broke('"join" for ana: ConnectionError: refused')).toBe(false);
  expect(broke('the container server stopped by itself')).toBe(false);
  expect(broke('the container ana stopped by itself')).toBe(true);
  expect(broke('the page of ben said nothing for too long')).toBe(true);
  expect(brokeTheRig('docker run failed: no such image', false)).toBe(true);
});
