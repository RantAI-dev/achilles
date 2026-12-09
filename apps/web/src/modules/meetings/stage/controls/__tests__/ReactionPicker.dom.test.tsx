import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MEETING_REACTIONS } from '../../../../../api/media/mediaSession';
import { ReactionPicker } from '../ReactionPicker';
import { expectNamedButtons } from './testUtils';

afterEach(() => {
  cleanup();
});

describe('ReactionPicker', () => {
  it('shows the six reactions as menu items once opened', async () => {
    render(<ReactionPicker onReact={mock(() => {})} />);
    fireEvent.click(screen.getByRole('button', { name: 'React' }));

    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([...MEETING_REACTIONS]);
  });

  it('sends the chosen reaction', async () => {
    const onReact = mock((_reaction: string) => {});
    render(<ReactionPicker onReact={onReact} />);
    fireEvent.click(screen.getByRole('button', { name: 'React' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '🎉' }));

    expect(onReact).toHaveBeenCalledWith('🎉');
  });

  it('does not open when disabled', () => {
    render(<ReactionPicker onReact={mock(() => {})} disabled />);
    const trigger = screen.getByRole('button', { name: 'React' }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
  });

  it('gives every button an accessible name, with the popup open', async () => {
    const { container } = render(<ReactionPicker onReact={mock(() => {})} />);
    expectNamedButtons(container);
    fireEvent.click(screen.getByRole('button', { name: 'React' }));
    await screen.findAllByRole('menuitem');
    expectNamedButtons(document.body);
  });
});
