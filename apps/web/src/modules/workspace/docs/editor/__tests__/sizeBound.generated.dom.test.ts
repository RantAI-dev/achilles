// The count made of a change before it is written is never below the update the binding then makes.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { seeded } from '../../../../../lib/docSync/__tests__/support/randomEdits';
import { detachDom } from '../../../../../test/dom';
import { writtenBytes } from '../changeSize';
import { fromBinding } from '../ownChanges';
import { block, openDom, p, text } from './helpers';
import { acts, pick } from './randomActs';
import { closeAll, watched } from './sized';

beforeAll(openDom);
afterEach(closeAll);
afterAll(detachDom);

const SEEDS = 24;
const STEPS = 60;
/** Long, so that text written anew shows far above what every update carries. */
const words = (letter: string) => `${letter.repeat(400)} ${letter.repeat(400)}`;

describe('the count of a change', () => {
  test.each(Array.from({ length: SEEDS }, (_, at) => at + 1))('covers its update (seed %d)', async (seed) => {
    const random = seeded(seed);
    const w = await watched([
      p(words('a')),
      block('bulletList', [block('listItem', [p(words('b'))]), block('listItem', [p(words('c'))])]),
      block('blockquote', [p(words('d'))]),
      block('table', [
        block('tableRow', [block('tableCell', [p(words('e'))]), block('tableCell', [p(words('f'))])]),
        block('tableRow', [block('tableCell', [p(words('g'))]), block('tableCell', [p(words('h'))])]),
      ]),
      block('codeBlock', [text(words('i'))], { language: 'ts' }),
      p(words('j')),
    ]);
    const typed = () => pick(random, ['k', ' ', '# ', '- ', '> ', '``` ', '**m** ', '---', words('n')]);
    const all = acts(typed, () => pick(random, ['o', 'p\nq', words('r'), `${words('s')}\n\n${words('t')}`]));
    const short: string[] = [];
    let act = 0;
    w.editor.on('transaction', ({ transaction }) => {
      const sent = w.sizes.splice(0).reduce((sum, size) => sum + size, 0);
      // Undo and redo arrive from the binding; they are measured on a copy.
      if (fromBinding(transaction) || !transaction.docChanged) return;
      const counted = writtenBytes(transaction.before, w.editor.state.doc);
      if (sent > counted) short.push(`act ${act}: ${sent} > ${counted}`);
    });
    for (let step = 0; step < STEPS; step += 1) {
      const chosen = pick(random, all);
      act = all.indexOf(chosen);
      chosen(random, w.editor);
    }
    expect(short).toEqual([]);
    expect(w.refused).toBe(0);
  });
});
