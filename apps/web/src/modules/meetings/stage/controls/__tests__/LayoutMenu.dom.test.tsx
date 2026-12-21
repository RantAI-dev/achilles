import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../../../test/expectAbsent';
import { DEFAULT_STAGE_VIEW, type StageViewState } from '../../stageLayout';
import { LayoutMenu } from '../LayoutMenu';
import { expectNamedButtons } from './testUtils';

afterEach(() => {
  cleanup();
});

async function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
  await screen.findByRole('menu', { name: 'Layout options' });
}

describe('LayoutMenu', () => {
  it('checks the current mode and changes it when another is chosen', async () => {
    const onViewChange = mock((_next: StageViewState) => {});
    render(<LayoutMenu view={DEFAULT_STAGE_VIEW} onViewChange={onViewChange} />);
    await openMenu();

    expect(screen.getByRole('menuitemradio', { name: 'Auto' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Gallery view' }));
    expect(onViewChange).toHaveBeenCalledWith({ ...DEFAULT_STAGE_VIEW, mode: 'gallery' });
  });

  it('toggles hideSelf from its item label', async () => {
    const onViewChange = mock((_next: StageViewState) => {});
    const { unmount } = render(<LayoutMenu view={DEFAULT_STAGE_VIEW} onViewChange={onViewChange} />);
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide my view' }));
    expect(onViewChange).toHaveBeenLastCalledWith({ ...DEFAULT_STAGE_VIEW, hideSelf: true });
    unmount();

    render(<LayoutMenu view={{ ...DEFAULT_STAGE_VIEW, hideSelf: true }} onViewChange={onViewChange} />);
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Show my view' }));
    expect(onViewChange).toHaveBeenLastCalledWith({ ...DEFAULT_STAGE_VIEW, hideSelf: false });
  });

  it('shows Picture in picture only when the prop is given, and calls it', async () => {
    const onPictureInPicture = mock(() => {});
    const { unmount } = render(
      <LayoutMenu view={DEFAULT_STAGE_VIEW} onViewChange={mock(() => {})} />
    );
    await openMenu();
    expectAbsent(screen.queryByRole('menuitem', { name: 'Picture in picture' }));
    unmount();

    render(
      <LayoutMenu view={DEFAULT_STAGE_VIEW} onViewChange={mock(() => {})} onPictureInPicture={onPictureInPicture} />
    );
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Picture in picture' }));
    expect(onPictureInPicture).toHaveBeenCalledTimes(1);
  });

  it('gives every button an accessible name, with the menu open', async () => {
    const { container } = render(
      <LayoutMenu view={DEFAULT_STAGE_VIEW} onViewChange={mock(() => {})} onPictureInPicture={mock(() => {})} />
    );
    expectNamedButtons(container);
    await openMenu();
    expectNamedButtons(document.body);
  });
});
