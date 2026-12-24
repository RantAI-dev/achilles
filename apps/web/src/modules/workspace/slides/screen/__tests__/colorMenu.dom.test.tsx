// The one colour menu of the screen: of text, fill, line and background.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Baseline } from 'lucide-react';
import { ColorMenu } from '../ColorMenu';

afterEach(cleanup);

const press = async (name: string) => {
  await act(async () => void fireEvent.click(screen.getByRole('button', { name })));
};

describe('the colour menu', () => {
  it('gives a theme colour, its lighter and darker steps, and a colour of one\'s own', async () => {
    const picked: unknown[] = [];
    render(<ColorMenu label="Fill colour" icon={Baseline} current={null} css={() => '#000000'} onPick={(value) => picked.push(value)} />);
    await press('Fill colour');
    for (const name of ['Accent 2', 'Accent 1, lighter 60%', 'Dark 1, darker 25%', 'Followed link']) {
      await press(name);
      // It closed after that choice.
      expect(screen.queryByRole('dialog') === null).toBe(true);
      await press('Fill colour');
    }
    const own = document.querySelector<HTMLInputElement>('input[type="color"]')!;
    await act(async () => void fireEvent.change(own, { target: { value: '#112233' } }));
    // The browser's own picker may still be up.
    expect(screen.queryByRole('dialog') === null).toBe(false);
    expect(picked).toStrictEqual([
      { c: 'accent2' },
      { c: 'accent1', mod: 40_000, off: 60_000 },
      { c: 'dk1', mod: 75_000 },
      { c: 'folHlink' },
      { c: '#112233' },
    ]);
  });

  it('marks the colour that is drawn, offers what else can be chosen, and says when boxes differ', async () => {
    const done: string[] = [];
    const css = ({ c, mod }: { c: string; mod?: number }) => (c === 'accent3' && !mod ? '#00ff00' : '#000000');
    const extra = [{ name: 'No fill', pressed: true, onPick: () => done.push('none') }];
    const view = render(<ColorMenu label="Fill colour" icon={Baseline} current="#00ff00" css={css} extra={extra} onPick={() => {}} />);
    await press('Fill colour');
    expect(screen.getByRole('button', { name: 'Accent 3' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Accent 2' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'No fill' }).getAttribute('aria-pressed')).toBe('true');
    await press('No fill');
    expect(done).toStrictEqual(['none']);
    view.rerender(<ColorMenu label="Fill colour" icon={Baseline} current={null} mixed css={css} onPick={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Fill colour: mixed' }) === null).toBe(false);
  });
});
