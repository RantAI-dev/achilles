import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MediaParticipantState, MediaSession } from '../../../../api/media/mediaSession';
import { expectAbsent } from '../../../../test/expectAbsent';
import { StageView, type StageViewProps } from '../StageView';
import { fitGrid, floatingSelfWidth, galleryPositions, maxGridTiles, type StageViewState } from '../stageLayout';
import { useStageViewState } from '../useStageViewState';
import { ANA, BUDI, CITRA, ME, fakeMedia, person, snapshotOf, userOf } from './stageFixtures';

afterEach(() => {
  cleanup();
});

type HarnessProps = {
  participants: MediaParticipantState[];
  session?: MediaSession | null;
  initial?: StageViewState;
  size?: { width: number; height: number };
  compact?: boolean;
  onChange?: (next: StageViewState) => void;
  hostUserId?: string;
};

/** StageView with real view state, so pin, hide and the +N tile change what the test sees. */
function Harness({ participants, session = null, initial, size = { width: 800, height: 500 }, compact, onChange, hostUserId }: HarnessProps) {
  const { view, setView } = useStageViewState(initial);
  const props: StageViewProps = {
    snapshot: snapshotOf(participants),
    session,
    userOf,
    view,
    onViewChange: (next) => {
      onChange?.(next);
      setView(next);
    },
    size,
    compact,
    hostUserId,
  };
  return <StageView {...props} />;
}

const root = () => screen.getByRole('region', { name: 'Stage' });
const slot = (name: string) => root().querySelectorAll(`[data-slot="${name}"]`);

describe('StageView layouts', () => {
  it('shows a gallery with data-layout, data-mode and data-cols for three people', () => {
    render(<Harness participants={[ME, ANA, BUDI]} />);
    expect(root().getAttribute('data-layout')).toBe('gallery');
    expect(root().getAttribute('data-mode')).toBe('auto');
    expect(root().getAttribute('data-cols')).toBe(String(fitGrid(3, 784, 484).cols));
    expect(slot('grid')).toHaveLength(3);
  });

  it('centres the partial last row of a three-person gallery', () => {
    render(<Harness participants={[ME, ANA, BUDI]} />);
    const fit = fitGrid(3, 784, 484);
    expect(fit.cols).toBe(2);
    const expected = galleryPositions(3, fit, 8);
    const wrappers = slot('grid').length === 3 ? Array.from(slot('grid')).map((t) => t.parentElement as HTMLElement) : [];
    expect(wrappers).toHaveLength(3);
    expect(wrappers[0].style.position).toBe('absolute');
    expect(parseFloat(wrappers[0].style.left)).toBe(0);
    // Two tiles fill row one; the third sits alone in row two, centred.
    expect(parseFloat(wrappers[2].style.left)).toBeCloseTo(expected[2].left, 5);
    expect(expected[2].left).toBeGreaterThan(0);
  });

  it('shows speaker view with the first remote large and the others in the strip', () => {
    render(<Harness participants={[ME, ANA, BUDI]} initial={{ mode: 'speaker', pinnedIdentity: null, hideSelf: false }} />);
    expect(root().getAttribute('data-layout')).toBe('speaker');
    expect(root().getAttribute('data-mode')).toBe('speaker');
    expect(slot('main')).toHaveLength(1);
    expect(slot('main')[0].getAttribute('data-participant-id')).toBe(ANA.userId);
    expect(slot('strip')).toHaveLength(2);
    expect(root().getAttribute('data-cols')).toBeNull();
  });

  it('shows the shared screen with the sharer label and everyone in the strip', () => {
    render(<Harness participants={[ME, { ...ANA, screenSharing: true }, BUDI]} />);
    expect(root().getAttribute('data-layout')).toBe('screen');
    expect(slot('screen')).toHaveLength(1);
    expect(screen.getByText('Ana Putri is presenting')).toBeTruthy();
    expect(slot('strip')).toHaveLength(3);
  });

  it('shows the two-person floating self view in auto mode', () => {
    render(<Harness participants={[ME, ANA]} />);
    expect(root().getAttribute('data-layout')).toBe('speaker');
    expect(root().getAttribute('data-mode')).toBe('auto');
    expect(slot('main')[0].getAttribute('data-participant-id')).toBe(ANA.userId);
    expect(slot('self')).toHaveLength(1);
    expect(slot('strip')).toHaveLength(0);
  });

  it('keeps the 300 x 169 stage at one main tile and two strip tiles, with and without compact', () => {
    for (const compact of [false, true]) {
      const { unmount } = render(
        <Harness participants={[ME, ANA, BUDI]} size={{ width: 300, height: 169 }} compact={compact} />
      );
      expect(root().getAttribute('data-layout')).toBe('speaker');
      expect(slot('main')).toHaveLength(1);
      expect(slot('strip')).toHaveLength(2);
      unmount();
    }
  });

  it('shows a mic state on the main tile and the floating self view in the compact window', () => {
    render(<Harness participants={[ME, ANA]} size={{ width: 320, height: 180 }} compact />);
    expect(root().getAttribute('data-layout')).toBe('speaker');
    expect(screen.getByRole('img', { name: 'Ana Putri mic on' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Alex Rahman mic on' })).toBeTruthy();
  });

  it('gives the floating self view no minimize button in the compact window, where the tile is too small for it', () => {
    render(<Harness participants={[ME, ANA]} size={{ width: 320, height: 180 }} compact />);
    expect(slot('self')).toHaveLength(1);
    expectAbsent(screen.queryByRole('button', { name: 'Minimize my view' }));
  });

  it('sizes the floating self view from the main tile and leaves room for the main name pill', () => {
    render(<Harness participants={[ME, ANA]} size={{ width: 320, height: 180 }} compact />);
    const mainWidth = parseFloat(slot('main')[0].parentElement!.style.width);
    const selfWrapper = slot('self')[0].parentElement as HTMLElement;
    const selfWidth = floatingSelfWidth(mainWidth);
    expect(parseFloat(selfWrapper.style.width)).toBeCloseTo(selfWidth, 5);
    expect(selfWidth).toBeGreaterThanOrEqual(72);

    const pill = screen.getByText('Ana Putri').closest('div') as HTMLElement;
    const reserved = /calc\(100% - (\d+(?:\.\d+)?)px\)/.exec(pill.style.maxWidth);
    expect(reserved).not.toBeNull();
    expect(parseFloat(reserved![1])).toBeGreaterThanOrEqual(selfWidth + 8);
  });

  it('forces the speaker layout when compact, whatever the mode', () => {
    render(
      <Harness
        participants={[ME, ANA, BUDI, CITRA]}
        compact
        initial={{ mode: 'gallery', pinnedIdentity: null, hideSelf: false }}
      />
    );
    expect(root().getAttribute('data-layout')).toBe('speaker');
    expect(root().getAttribute('data-mode')).toBe('speaker');
    expectAbsent(screen.queryByRole('button', { name: /^Options for/ }));
  });
});

describe('StageView controls', () => {
  it('pins and unpins a person through the tile menu', async () => {
    const changes: StageViewState[] = [];
    render(<Harness participants={[ME, ANA, BUDI]} onChange={(v) => changes.push(v)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Options for Budi Santoso' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin Budi Santoso' }));
    expect(changes.at(-1)?.pinnedIdentity).toBe('budi');
    expect(root().getAttribute('data-layout')).toBe('speaker');
    expect(slot('main')[0].getAttribute('data-participant-id')).toBe(BUDI.userId);

    fireEvent.click(screen.getByRole('button', { name: 'Options for Budi Santoso' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Unpin Budi Santoso' }));
    expect(changes.at(-1)?.pinnedIdentity).toBeNull();
  });

  it('hides my floating self view with its minimize button, then shows it again', () => {
    render(<Harness participants={[ME, ANA]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize my view' }));
    expect(slot('self')).toHaveLength(0);
    expect(slot('main')[0].getAttribute('data-participant-id')).toBe(ANA.userId);

    fireEvent.click(screen.getByRole('button', { name: 'Show my view' }));
    expect(slot('self')).toHaveLength(1);
    expectAbsent(screen.queryByRole('button', { name: 'Show my view' }));
  });

  it('minimizes my view from the floating self view', () => {
    render(<Harness participants={[ME, ANA]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize my view' }));
    expect(slot('self')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Show my view' })).toBeTruthy();
  });

  it('gives the floating self view its minimize button and no tile menu', () => {
    render(<Harness participants={[ME, ANA]} />);
    const selfWrapper = slot('self')[0].parentElement as HTMLElement;
    expect(selfWrapper.querySelector('button[aria-label="Minimize my view"]')).not.toBeNull();
    expectAbsent(screen.queryByRole('button', { name: 'Options for Alex Rahman' }));
    expect(screen.getByRole('button', { name: 'Options for Ana Putri' })).toBeTruthy();
  });

  it('sizes the minimize button for a 72 px self tile (class only: happy-dom has no layout)', () => {
    render(<Harness participants={[ME, ANA]} />);
    const minimize = screen.getByRole('button', { name: 'Minimize my view' });
    expect(minimize.className).toContain('h-6');
    expect(minimize.className).toContain('w-6');
  });

  it('folds the people that do not fit into a +N tile that switches to speaker view', () => {
    const cap = maxGridTiles(784, 484);
    const many = [ME, ...Array.from({ length: cap + 1 }, (_, i) => person(`p${i}`))];
    const changes: StageViewState[] = [];
    render(<Harness participants={many} onChange={(v) => changes.push(v)} />);
    const more = screen.getByRole('button', { name: `${many.length - (cap - 1)} more people` });
    expect(more.textContent).toBe(`+${many.length - (cap - 1)}`);
    fireEvent.click(more);
    expect(changes.at(-1)?.mode).toBe('speaker');
    expect(root().getAttribute('data-layout')).toBe('speaker');
  });

  it('keeps the filmstrip of a shared screen inside a narrow stage, shrinking the tiles', () => {
    render(
      <Harness participants={[ME, { ...ANA, screenSharing: true }, BUDI]} size={{ width: 562, height: 660 }} />
    );
    expect(root().getAttribute('data-layout')).toBe('screen');
    const tiles = Array.from(slot('strip')).map((t) => t.parentElement as HTMLElement);
    expect(tiles).toHaveLength(3);
    const used = tiles.reduce((sum, el) => sum + parseFloat(el.style.width), 0) + 8 * (tiles.length - 1);
    expect(used).toBeLessThanOrEqual(562 - 16 + 0.001);
  });

  it('centres the lone filmstrip tile when the self view is hidden', () => {
    const cases: Array<{ size: { width: number; height: number }; axis: 'left' | 'top' }> = [
      { size: { width: 800, height: 500 }, axis: 'top' },
      { size: { width: 500, height: 700 }, axis: 'left' },
    ];
    for (const { size, axis } of cases) {
      const { unmount } = render(
        <Harness
          participants={[ME, ANA, BUDI]}
          size={size}
          initial={{ mode: 'speaker', pinnedIdentity: 'ana', hideSelf: true }}
        />
      );
      const wrappers = Array.from(slot('strip')).map((t) => t.parentElement as HTMLElement);
      expect(wrappers).toHaveLength(1);
      const wrapper = wrappers[0];
      // Centred on the strip axis: equal margins on both sides inside the padded content box.
      if (axis === 'left') {
        expect(parseFloat(wrapper.style.left) * 2 + parseFloat(wrapper.style.width)).toBeCloseTo(size.width - 16, 5);
      } else {
        expect(parseFloat(wrapper.style.top) * 2 + parseFloat(wrapper.style.height)).toBeCloseTo(size.height - 16, 5);
      }
      unmount();
    }
  });

  it('shows the local presenter a card with Stop sharing, never their own screen', () => {
    const media = fakeMedia([{ ...ME, screenSharing: true }, ANA]);
    render(<Harness participants={[{ ...ME, screenSharing: true }, ANA]} session={media.session} />);
    expect(root().getAttribute('data-layout')).toBe('screen');
    expect(screen.getByText('You are presenting')).toBeTruthy();
    expect(slot('screen')).toHaveLength(1);
    expect(root().querySelector('video[muted]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));
    expect(media.screenShare).toEqual([false]);
  });

  it('gives every button an accessible name, with the tile menu open', async () => {
    render(<Harness participants={[ME, ANA, BUDI]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Options for Alex Rahman' }));
    await screen.findByRole('menuitem', { name: 'Pin Alex Rahman' });
    const buttons = Array.from(document.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect((button.getAttribute('aria-label') ?? button.textContent ?? '').trim()).not.toBe('');
    }
  });
});

describe('StageView compact filmstrip', () => {
  it('fits three strip tiles, with their gaps, inside a 300 x 169 floating window while someone shares', () => {
    // The floating window's box is 300 x 169; the stage pads 8 px on each side.
    render(
      <Harness
        participants={[ME, { ...ANA, screenSharing: true }, BUDI]}
        compact
        size={{ width: 300, height: 169 }}
      />
    );
    expect(root().getAttribute('data-layout')).toBe('screen');
    const tiles = Array.from(slot('strip')).map((t) => t.parentElement as HTMLElement);
    expect(tiles).toHaveLength(3);
    const heights = tiles.map((tile) => parseFloat(tile.style.height));
    const gaps = 8 * (tiles.length - 1);
    const stageHeight = 169 - 8 * 2;
    expect(heights.reduce((sum, h) => sum + h, 0) + gaps).toBeLessThanOrEqual(stageHeight + 0.001);
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(36);
  });

  it('keeps 112 px strip tiles for two people in the 300 x 169 window', () => {
    render(<Harness participants={[ME, ANA, BUDI]} compact size={{ width: 300, height: 169 }} />);
    const wrappers = Array.from(slot('strip')).map((t) => t.parentElement as HTMLElement);
    expect(wrappers).toHaveLength(2);
    for (const wrapper of wrappers) {
      expect(parseFloat(wrapper.style.width)).toBeCloseTo(112, 5);
      expect(parseFloat(wrapper.style.height)).toBeCloseTo(63, 5);
    }
  });

  it('shows only the hand icon in the badge on a strip tile shorter than 72 px, off the name pill', () => {
    render(
      <Harness participants={[ME, ANA, { ...BUDI, handRaised: true }]} compact size={{ width: 300, height: 169 }} />
    );
    const stripTile = Array.from(slot('strip')).find((t) => t.getAttribute('data-participant-id') === BUDI.userId);
    expect(stripTile).toBeTruthy();
    expect(parseFloat((stripTile!.parentElement as HTMLElement).style.height)).toBeLessThan(72);

    const badge = screen.getByLabelText('Hand raised');
    expect(badge.textContent?.trim()).toBe('');
    const corner = badge.closest('div') as HTMLElement;
    expect(corner.className).toContain('top-2');
    expect(corner.className).toContain('right-2');

    // The name pill stays visible in the bottom left.
    expect(screen.getByText('Budi Santoso')).toBeTruthy();
  });
});
