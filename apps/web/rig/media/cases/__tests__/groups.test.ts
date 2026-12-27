import { expect, test } from 'bun:test';
import { choose, groupsOf, LIMIT_SECONDS } from '../groups.ts';
import { CASES } from '../list.ts';
import { caseOf } from './made.ts';

const three = ['a', 'b', 'c'].map((name) => caseOf({ name, seconds: 100 }));
const names = (groups: ReturnType<typeof groupsOf>) => groups.map((group) => group.map(({ name }) => name).join(''));

test('a group is cut where the next case would make it too long, the stack counted in', () => {
  expect(names(groupsOf(three, 340))).toEqual(['abc']);
  expect(names(groupsOf(three, 339))).toEqual(['ab', 'c']);
  expect(names(groupsOf([three[0]!, caseOf({ name: 'x', seconds: 250 }), three[1]!], 300))).toEqual(['a', 'x', 'b']);
});

test('a case that fits in no group is refused', () => {
  expect(() => groupsOf(three, 139)).toThrow('longer than a group');
});

test('a case is chosen by its name and a group by its number', () => {
  expect(choose(three, { case: 'b' })).toEqual([three[1]]);
  expect(choose(three, { case: 'c,a' })).toEqual([three[0], three[2]]);
  expect(choose(three, {})).toEqual(three);
  expect(() => choose(three, { case: 'a,z' })).toThrow('there are a, b, c');
  expect(() => choose(three, { group: '9' })).toThrow('--group is 1 to 1');
});

test('the suite has names of its own, and each case a check that breaks it', () => {
  expect(new Set(CASES.map(({ name }) => name)).size).toBe(CASES.length);
  for (const { broken } of CASES) {
    expect(broken.fails === '' || broken.what === '').toBe(false);
    expect(broken.step !== undefined || broken.event !== undefined).toBe(true);
  }
  expect(groupsOf(CASES).flat()).toEqual([...CASES]);
  expect(LIMIT_SECONDS).toBeLessThanOrEqual(600);
});

test('a case that needs another stack is alone with those that need the same', () => {
  const setup = { why: 'no UDP' };
  const list = [three[0]!, caseOf({ name: 'x', setup }), caseOf({ name: 'y', setup }), caseOf({ name: 'z', setup: { why: 'no UDP' } }), three[1]!];
  expect(names(groupsOf(list, 1000))).toEqual(['a', 'xy', 'z', 'b']);
});
