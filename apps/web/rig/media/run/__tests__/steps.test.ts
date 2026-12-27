import { expect, test } from 'bun:test';
import { parseSteps } from '../steps';

test('steps are read in order, with their lengths in seconds', () => {
  expect(parseSteps(' clean:20  rate400:40\nclean:1.5 ')).toEqual([
    { step: 'clean', seconds: 20 },
    { step: 'rate400', seconds: 40 },
    { step: 'clean', seconds: 1.5 },
  ]);
});

test('a step that is misspelt or has no length is refused by name', () => {
  for (const [text, named] of [['', /no steps/], ['clean', /"clean"/], ['clean:0', /"clean:0"/], ['clean:-3', /not a step/], ['rate500:40', /rate500/], ['toString:4', /toString/]] as const) {
    expect(() => parseSteps(text)).toThrow(named);
  }
});
