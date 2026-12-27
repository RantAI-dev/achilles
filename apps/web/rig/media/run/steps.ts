import type { StepName } from '../types.ts';
import type { PlannedStep } from './result.ts';

const NAMES: Record<StepName, true> = {
  clean: true, rate400: true, rate600: true, loss10: true, jitter: true, bunched: true, cut: true, tcponly: true,
  jitter40: true, bunched40: true,
};

/** Reads `clean:20 rate400:40 clean:45`: names with their length in seconds, in order. */
export function parseSteps(text: string): PlannedStep[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new Error('no steps given, write for example "clean:20 rate400:40 clean:45"');
  return words.map((word) => {
    const [, name, seconds] = /^(\w+):(\d+(?:\.\d+)?)$/.exec(word) ?? [];
    if (!name || !(Number(seconds) > 0)) throw new Error(`not a step: "${word}", write for example "clean:20"`);
    if (!Object.hasOwn(NAMES, name)) throw new Error(`unknown step "${name}", known are ${Object.keys(NAMES).join(', ')}`);
    return { step: name as StepName, seconds: Number(seconds) };
  });
}
