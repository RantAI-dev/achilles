/** The command line of `pairs.ts`. */
import { parseArgs } from 'node:util';
import type { BrowserKind } from '../types.ts';
import { CORES_PER_SIDE } from './schedule.ts';
import { type FaultStep, fitSteps, parseSteps, STEP_ORDER } from './timeline.ts';

export interface Options {
  reference: string;
  candidate: string;
  browser: BrowserKind;
  steps: FaultStep[];
  /** Given up to stay within `--minutes`. */
  dropped: FaultStep[];
  pairs: number;
  noisePairs: number;
  /** Cores that each server has for itself. */
  serverCores: number;
  quick: boolean;
  out?: string;
}

function count(name: string, text: string, least: number): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < least) throw new Error(`--${name} is a whole number from ${least} on`);
  return value;
}

export function parseOptions(args: string[]): Options {
  const { values } = parseArgs({
    args,
    options: {
      reference: { type: 'string' },
      candidate: { type: 'string' },
      browser: { type: 'string', default: 'chrome' },
      steps: { type: 'string' },
      pairs: { type: 'string' },
      'noise-pairs': { type: 'string' },
      minutes: { type: 'string' },
      'server-cores': { type: 'string', default: '1' },
      quick: { type: 'boolean', default: false },
      out: { type: 'string' },
    },
  });
  const { reference, candidate, browser, quick } = values;
  if (!reference || !candidate) throw new Error('--reference <recipe> and --candidate <recipe> are both needed');
  if (browser !== 'chrome' && browser !== 'firefox') throw new Error('--browser is chrome or firefox');
  if (quick && (values.pairs !== undefined || values['noise-pairs'] !== undefined)) {
    throw new Error('--quick is one pair without noise pairs, so it takes neither --pairs nor --noise-pairs');
  }
  const pairs = quick ? 1 : count('pairs', values.pairs ?? '5', 1);
  const noisePairs = quick ? 0 : count('noise-pairs', values['noise-pairs'] ?? '2', 0);
  const serverCores = count('server-cores', values['server-cores'], 1);
  if (serverCores >= CORES_PER_SIDE) throw new Error(`--server-cores is at most ${CORES_PER_SIDE - 1}: a side has ${CORES_PER_SIDE} cores, and the browsers need one`);
  const wanted = values.steps === undefined ? [...STEP_ORDER] : parseSteps(values.steps);
  let steps = wanted;
  let dropped: FaultStep[] = [];
  if (values.minutes !== undefined) {
    const minutes = Number(values.minutes);
    if (!(minutes > 0)) throw new Error('--minutes is a number above 0');
    ({ kept: steps, dropped } = fitSteps(wanted, pairs + noisePairs, minutes));
  }
  return { reference, candidate, browser, steps, dropped, pairs, noisePairs, serverCores, quick, out: values.out };
}
