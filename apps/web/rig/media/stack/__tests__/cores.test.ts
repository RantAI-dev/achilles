import { expect, test } from 'bun:test';
import type { ServerRecipe } from '../../types.ts';
import { cpusOfSet, splitCores } from '../cores.ts';
import { runArgs } from '../docker.ts';
import { serverContainer } from '../stack.ts';

test('the last cores belong to the server and all others to the rest of the stack', () => {
  expect(splitCores('0-3')).toEqual({ server: '3', others: '0,1,2', serverCpus: 1 });
  expect(splitCores('4-7', 2)).toEqual({ server: '6,7', others: '4,5', serverCpus: 2 });
  expect(splitCores('6,0-1')).toEqual({ server: '6', others: '0,1', serverCpus: 1 });
});

test('a stack without given cores is not pinned', () => {
  expect(splitCores(undefined)).toEqual({ serverCpus: 2 });
});

test('cores that leave none for the browsers are refused', () => {
  expect(() => splitCores('3')).toThrow('leave none for the browsers');
  expect(() => splitCores('0-3', 4)).toThrow('leave none for the browsers');
  expect(() => splitCores('3-0')).toThrow('leave none for the browsers');
});

test('the server container is held to its own cores and to as many CPUs', () => {
  const recipe: ServerRecipe = { name: 's', image: 'i', command: ['go'], config: '', memory: '1g' };
  const args = (cores?: string) => runArgs('mrig-1', serverContainer(recipe, '10.231.0.10', '/c', splitCores(cores))).join(' ');
  expect(args('4-7')).toContain('--cpus 1 ');
  expect(args('4-7')).toContain('--cpuset-cpus 7 ');
  expect(args()).toContain('--cpus 2 ');
  expect(args().includes('--cpuset-cpus')).toBe(false);
});

test('a container limited by its cores alone gets one CPU for each', () => {
  expect(cpusOfSet(splitCores('0-7').others, 2)).toBe(7);
  expect(cpusOfSet('0-1,4', 2)).toBe(3);
  expect(cpusOfSet(splitCores(undefined).others, 2)).toBe(2);
});
