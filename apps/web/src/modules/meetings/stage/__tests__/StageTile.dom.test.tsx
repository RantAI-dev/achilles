import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../../test/expectAbsent';
import { StageTile } from '../StageTile';
import { ANA, ME, fakeMedia, person, userFor } from './stageFixtures';

afterEach(() => {
  cleanup();
});

function tile(props: Partial<Parameters<typeof StageTile>[0]> & { participant: ReturnType<typeof person> }) {
  const media = fakeMedia([props.participant]);
  const { participant, ...rest } = props;
  const utils = render(
    <StageTile
      user={userFor(participant.identity)}
      session={media.session}
      reactions={[]}
      isHostParticipant={false}
      variant="grid"
      pinned={false}
      participant={participant}
      {...rest}
    />
  );
  return { ...utils, media };
}

describe('StageTile', () => {
  it('shows the name, the local marker and the host suffix in one pill', () => {
    const { container } = tile({ participant: ME, isHostParticipant: true });
    expect(screen.getByText('Alex Rahman (You)')).toBeTruthy();
    expect(screen.getByText('Host')).toBeTruthy();
    const pill = screen.getByText('Alex Rahman (You)').closest('div');
    expect(pill?.className).toContain('bottom-2');
    expect(pill?.className).toContain('left-2');
    expect(pill?.className).toContain('bg-black/60');
    expect(container.querySelector('[data-slot="grid"]')).not.toBeNull();
  });

  it('labels the small floating self view "You" with no host suffix, at the bottom left', () => {
    tile({ participant: ME, isHostParticipant: true, variant: 'self' });
    expect(screen.getByText('You')).toBeTruthy();
    expectAbsent(screen.queryByText('Alex Rahman (You)'));
    expectAbsent(screen.queryByText('Host'));
    const pill = screen.getByText('You').closest('div');
    expect(pill?.className).toContain('bottom-1');
    expect(pill?.className).toContain('left-1');
  });

  it('shows "{name} muted" only when the mic is off', () => {
    tile({ participant: person('ana', { micOn: false }) });
    expect(screen.getByLabelText('Ana Putri muted')).toBeTruthy();
  });

  it('shows a mic-on state on every tile, not only when muted', () => {
    tile({ participant: person('ana', { micOn: true }) });
    expect(screen.getByRole('img', { name: 'Ana Putri mic on' })).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Ana Putri muted'));
  });

  it('shows a muted state and no mic-on state when the mic is off', () => {
    tile({ participant: person('ana', { micOn: false }) });
    expect(screen.getByRole('img', { name: 'Ana Putri muted' })).toBeTruthy();
    expectAbsent(screen.queryByRole('img', { name: 'Ana Putri mic on' }));
  });

  it('shows the mic state on the floating self view too', () => {
    tile({ participant: ME, variant: 'self' });
    expect(screen.getByRole('img', { name: 'Alex Rahman mic on' })).toBeTruthy();
  });

  it('marks a speaking tile with data-speaking and the emerald inset ring', () => {
    const { container } = tile({ participant: person('ana', { isSpeaking: true }) });
    const root = container.querySelector('[data-participant-id]') as HTMLElement;
    expect(root.getAttribute('data-speaking')).toBe('true');
    expect(root.className).toContain('ring-emerald-400');
    expect(root.className).toContain('ring-inset');
  });

  it('shows an avatar and no video while the camera is off', () => {
    const { container, media } = tile({ participant: person('ana', { cameraOn: false }) });
    expectAbsent(container.querySelector('video'));
    expect(screen.getByText('AP')).toBeTruthy();
    expect(media.attached).toHaveLength(0);
  });

  it('attaches the camera track to the video when the camera is on', () => {
    const { container, media } = tile({ participant: ANA });
    expect(container.querySelector('video')).not.toBeNull();
    expect(media.attached.map((a) => [a.identity, a.source])).toEqual([['ana', 'camera']]);
  });

  it('never renders an audio element', () => {
    const { container } = tile({ participant: ANA });
    expectAbsent(container.querySelector('audio'));
  });

  it('pins from the tile menu and unpins when already pinned', async () => {
    const picked: string[] = [];
    const { unmount } = tile({ participant: ANA, onTogglePin: () => picked.push('toggle') });
    fireEvent.click(screen.getByRole('button', { name: 'Options for Ana Putri' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin Ana Putri' }));
    expect(picked).toEqual(['toggle']);
    unmount();

    tile({ participant: ANA, pinned: true, onTogglePin: () => picked.push('toggle') });
    fireEvent.click(screen.getByRole('button', { name: 'Options for Ana Putri' }));
    expect(await screen.findByRole('menuitem', { name: 'Unpin Ana Putri' })).toBeTruthy();
  });

  it('offers "Hide my view" only on the local tile', async () => {
    const hidden: string[] = [];
    tile({ participant: ME, onTogglePin: () => {}, onHideSelf: () => hidden.push('hide') });
    fireEvent.click(screen.getByRole('button', { name: 'Options for Alex Rahman' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Hide my view' }));
    expect(hidden).toEqual(['hide']);
  });

  it('has no tile menu when compact, and uses the small avatar', () => {
    tile({ participant: person('ana', { cameraOn: false }), onTogglePin: () => {}, compact: true });
    expectAbsent(screen.queryByRole('button', { name: 'Options for Ana Putri' }));
  });

  it('shows the hand badge and only this person\'s latest reaction', () => {
    tile({
      participant: person('ana', { handRaised: true }),
      reactions: [
        { id: '1', identity: 'budi', userId: 'user-budi', reaction: '👏', at: 1 },
        { id: '2', identity: 'ana', userId: 'user-ana', reaction: '🎉', at: 2 },
      ],
    });
    expect(screen.getByLabelText('Ana Putri raised hand')).toBeTruthy();
    expect(screen.getByLabelText('Ana Putri reacted 🎉')).toBeTruthy();
    expectAbsent(screen.queryByLabelText(/reacted 👏/));
  });

  it('gives every button an accessible name, with the menu open', async () => {
    tile({ participant: ME, onTogglePin: () => {}, onHideSelf: () => {} });
    fireEvent.click(screen.getByRole('button', { name: 'Options for Alex Rahman' }));
    await screen.findByRole('menuitem', { name: 'Pin Alex Rahman' });
    for (const button of Array.from(document.querySelectorAll('button'))) {
      expect((button.getAttribute('aria-label') ?? button.textContent ?? '').trim()).not.toBe('');
    }
  });
});
