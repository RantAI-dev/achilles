import { describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Users } from 'lucide-react';
import { useState } from 'react';
import { type Appearance, isIconName } from '../../../lib/appearance';
import { AppearancePicker } from '../AppearancePicker';
import { APPEARANCE_EMOJI } from '../emojiSet';
import { APPEARANCE_ICONS } from '../iconSet';

function mount(start: Required<Appearance> = { icon: null, color: null }) {
  const seen: Appearance[] = [];
  let submits = 0;
  const Host = () => {
    const [value, setValue] = useState(start);
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submits += 1;
        }}
      >
        <AppearancePicker
          label="Team icon"
          auto={{ Icon: Users }}
          value={value}
          onChange={(next) => {
            seen.push(next);
            setValue(next);
          }}
        />
      </form>
    );
  };
  render(<Host />);
  return { seen, submits: () => submits };
}

const open = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Team icon' }));
  return within(await screen.findByRole('dialog', { name: 'Team icon' }));
};

describe('AppearancePicker', () => {
  it('offers only names the server takes, each once', () => {
    const names = APPEARANCE_ICONS.map((icon) => icon.name);
    expect(names.filter((name) => !isIconName(name))).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(APPEARANCE_EMOJI.map((e) => e.emoji)).size).toBe(APPEARANCE_EMOJI.length);
  });

  it('picks an icon and a colour together, then goes back to automatic', async () => {
    const { seen } = mount();
    const panel = await open();
    await userEvent.click(panel.getByRole('button', { name: 'Rocket' }));
    await userEvent.click(panel.getByRole('button', { name: 'Orange' }));
    expect(seen.at(-1)).toEqual({ icon: 'rocket', color: 'orange' });
    expect(panel.getByRole('button', { name: 'Rocket' }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(panel.getByRole('button', { name: 'Reset' }));
    expect(seen.at(-1)).toEqual({ icon: null, color: null });
  });

  it('takes any pasted emoji, and Enter picks the first match without sending the form', async () => {
    const { seen, submits } = mount();
    const panel = await open();
    await userEvent.click(panel.getByText('Emoji'));
    await userEvent.click(panel.getByPlaceholderText('Search, or paste any emoji'));
    await userEvent.paste('🦖');
    await userEvent.keyboard('{Enter}');
    expect(seen.at(-1)).toEqual({ icon: '🦖', color: null });
    expect(submits()).toBe(0);
  });

  it('moves through the grid with the arrow keys', async () => {
    const { seen } = mount();
    const panel = await open();
    panel.getByRole('button', { name: 'Blue' }).focus();
    await userEvent.keyboard('{ArrowRight}{Enter}');
    expect(seen.at(-1)).toEqual({ icon: null, color: 'purple' });
  });
});
