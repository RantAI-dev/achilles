// What the parts put into the `/` menu: offered where their toolbar button is on, and nowhere else.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, screen, within } from '@testing-library/react';
import { Minus } from 'lucide-react';
import { imagesPart } from '../../insert/images';
import { tablesPart } from '../../insert/tables';
import { menuItems } from '../slashItems';
import { addPart, blocks, cleanUp, closed, editor, key, lastBlock, opened, options, setUp, write } from './support';

beforeEach(() => {
  setUp();
  addPart(imagesPart);
  addPart(tablesPart);
});
afterEach(cleanUp);

const button = (name: string) =>
  within(screen.getByRole('toolbar', { name: 'Text formatting' })).getByRole('button', { name });
const offered = () => menuItems(editor()).map((item) => item.label);
const picker = () => document.querySelector<HTMLInputElement>('input[data-image-input]')!;

describe('the items of the parts', () => {
  it.each(['Image', 'Table'])('offers %s where its button is on, also in a table cell', async (name) => {
    await opened();
    write(`/${name}`);
    expect(options()).toEqual([name]);
    expect(button(name).getAttribute('aria-disabled')).toBe('false');
    act(() => void editor().chain().focus('end').splitBlock().insertTable({ rows: 1, cols: 1 }).run());
    expect(editor().isActive('table')).toBe(true);
    expect(button(name).getAttribute('aria-disabled')).toBe('false');
    write(`/${name}`);
    expect(options()).toEqual([name]);
  }, 20000);

  it.each(['Image', 'Table'])('does not offer %s where its button is off', async (name) => {
    await opened();
    expect(offered()).toContain(name);
    act(() => void editor().setEditable(false));
    // The toolbar goes by the same rule; it is drawn anew only when the session says something.
    expect(offered()).not.toContain(name);
  }, 20000);

  it('opens the file choice for an image, the word taken away', async () => {
    await opened();
    let opens = 0;
    picker().click = () => void (opens += 1);
    write('Ask /image');
    key('Enter');
    expect(opens).toBe(1);
    expect(lastBlock()).toBe('paragraph:Ask ');
  }, 20000);

  it('puts in a table', async () => {
    await opened();
    write('/table');
    key('Enter');
    expect(blocks().some((block) => block.startsWith('table:'))).toBe(true);
    expect(blocks().join()).not.toContain('/table');
  }, 20000);

  it('changes nothing when the item cannot run any more', async () => {
    let allowed = true;
    let runs = 0;
    addPart({
      name: 'sometimes',
      slashItems: [
        {
          id: 'sometimes',
          label: 'Sometimes',
          keywords: [],
          icon: Minus,
          group: 'insert',
          canRun: () => allowed,
          run: () => void (runs += 1),
        },
      ],
    });
    await opened();
    write('/some');
    allowed = false;
    key('Enter');
    expect(runs).toBe(0);
    expect(lastBlock()).toBe('paragraph:/some');
    expect(closed()).toBe(true);
  }, 20000);
});
