import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../../test/expectAbsent';
import { ConnectionQualityBadge } from '../ConnectionQualityBadge';
import { StageTile } from '../StageTile';
import { fakeMedia, person, userFor } from './stageFixtures';

afterEach(() => {
  cleanup();
});

describe('ConnectionQualityBadge', () => {
  it('names another person poor connection, quietly', () => {
    render(<ConnectionQualityBadge quality="poor" isLocal={false} />);
    const text = screen.getByText('Poor connection');
    expect(text.parentElement?.getAttribute('aria-live')).toBeNull();
    expect(text.parentElement?.getAttribute('role')).toBeNull();
    expect(text.parentElement?.getAttribute('aria-label')).toBeNull();
    expectAbsent(screen.queryByRole('img', { name: 'Poor connection' }));
  });

  it('names another person lost connection, quietly', () => {
    render(<ConnectionQualityBadge quality="lost" isLocal={false} />);
    expect(screen.getByText('Connection lost')).toBeTruthy();
    expect(screen.getByText('Connection lost').parentElement?.getAttribute('aria-live')).toBeNull();
  });

  it('names your own poor connection and announces it politely', () => {
    render(<ConnectionQualityBadge quality="poor" isLocal={true} />);
    expect(screen.getByText('Your connection is poor')).toBeTruthy();
    expect(screen.getByText('Your connection is poor').parentElement?.getAttribute('aria-live')).toBe('polite');
  });

  it('names your own lost connection and announces it politely', () => {
    render(<ConnectionQualityBadge quality="lost" isLocal={true} />);
    expect(screen.getByText('Connection lost').parentElement?.getAttribute('aria-live')).toBe('polite');
  });

  it('shows the icon alone on a small tile, named as an image', () => {
    render(<ConnectionQualityBadge quality="poor" isLocal={false} iconOnly />);
    const badge = screen.getByRole('img', { name: 'Poor connection' });
    expect(badge.getAttribute('aria-live')).toBeNull();
    expectAbsent(screen.queryByText('Poor connection'));
  });

  it('keeps the polite live region on your own icon-only mark', () => {
    render(<ConnectionQualityBadge quality="lost" isLocal={true} iconOnly />);
    expect(screen.getByRole('img', { name: 'Connection lost' }).getAttribute('aria-live')).toBe('polite');
  });
});

describe('StageTile connection quality', () => {
  function tile(
    participant: ReturnType<typeof person>,
    tileHeight?: number,
    variant: 'grid' | 'strip' | 'self' = 'grid',
    tileWidth?: number,
    compact = false
  ) {
    const media = fakeMedia([participant]);
    return render(
      <StageTile
        participant={participant}
        user={userFor(participant.identity)}
        session={media.session}
        reactions={[]}
        isHostParticipant={false}
        variant={variant}
        pinned={false}
        tileHeight={tileHeight}
        tileWidth={tileWidth}
        compact={compact}
      />
    );
  }

  it('shows the mark with its words on a full-size tile', () => {
    tile(person('ana', { connectionQuality: 'poor' }), 180);
    expect(screen.getByText('Poor connection')).toBeTruthy();
  });

  it('shows only the icon on a short tile', () => {
    tile(person('ana', { connectionQuality: 'lost' }), 60, 'strip');
    expect(screen.getByRole('img', { name: 'Connection lost' })).toBeTruthy();
    expectAbsent(screen.queryByText('Connection lost'));
  });

  it('shows only the icon on a narrow tile under 220 px wide', () => {
    tile(person('ana', { connectionQuality: 'poor' }), 180, 'grid', 180);
    expect(screen.getByRole('img', { name: 'Poor connection' })).toBeTruthy();
    expectAbsent(screen.queryByText('Poor connection'));
  });

  it('shows the words on a wide tile', () => {
    tile(person('ana', { connectionQuality: 'poor' }), 180, 'grid', 320);
    expect(screen.getByText('Poor connection')).toBeTruthy();
  });

  it('shows only the icon on the floating self tile', () => {
    tile(person('me', { isLocal: true, connectionQuality: 'poor' }), 99, 'self', 176);
    expect(screen.getByRole('img', { name: 'Your connection is poor' })).toBeTruthy();
    expectAbsent(screen.queryByText('Your connection is poor'));
  });

  it('hides the mark on a tile under 56 px tall', () => {
    tile(person('ana', { connectionQuality: 'lost' }), 40, 'strip', 72);
    expectAbsent(screen.queryByRole('img', { name: 'Connection lost' }));
    expectAbsent(screen.queryByText('Connection lost'));
  });

  it('shows your own lost mark on your tile, announced politely', () => {
    tile(person('me', { isLocal: true, connectionQuality: 'lost' }), 180);
    expect(screen.getByText('Connection lost').parentElement?.getAttribute('aria-live')).toBe('polite');
  });

  it('leaves your own mark to the small window, and still shows other people theirs', () => {
    tile(person('me', { isLocal: true, connectionQuality: 'lost' }), 164, 'grid', 291, true);
    expect(screen.queryByText('Connection lost') === null).toBe(true);
    cleanup();
    tile(person('ana', { connectionQuality: 'lost' }), 164, 'grid', 291, true);
    expect(screen.getByText('Connection lost')).toBeTruthy();
  });

  it('shows your own lost mark on your stage tile while reconnecting and clears it on recovery', () => {
    const media = fakeMedia([person('me', { isLocal: true, connectionQuality: 'lost' })]);
    const lost = person('me', { isLocal: true, connectionQuality: 'lost' });
    const { rerender } = render(
      <StageTile
        participant={lost}
        user={userFor('me')}
        session={media.session}
        reactions={[]}
        isHostParticipant={false}
        variant="grid"
        pinned={false}
        tileHeight={180}
      />
    );
    expect(screen.getByText('Connection lost').parentElement?.getAttribute('aria-live')).toBe('polite');
    rerender(
      <StageTile
        participant={person('me', { isLocal: true })}
        user={userFor('me')}
        session={media.session}
        reactions={[]}
        isHostParticipant={false}
        variant="grid"
        pinned={false}
        tileHeight={180}
      />
    );
    expectAbsent(screen.queryByText('Connection lost'));
    expectAbsent(screen.queryByRole('img', { name: 'Connection lost' }));
  });

  it('keeps a held remote placeholder on stage with its lost mark until the person is back', () => {
    const media = fakeMedia([
      person('ana', { micOn: false, cameraOn: false, connectionQuality: 'lost' }),
    ]);
    const held = person('ana', { micOn: false, cameraOn: false, connectionQuality: 'lost' });
    const { rerender } = render(
      <StageTile
        participant={held}
        user={userFor('ana')}
        session={media.session}
        reactions={[]}
        isHostParticipant={false}
        variant="grid"
        pinned={false}
        tileHeight={180}
      />
    );
    expect(screen.getByText('Connection lost')).toBeTruthy();
    rerender(
      <StageTile
        participant={person('ana')}
        user={userFor('ana')}
        session={media.session}
        reactions={[]}
        isHostParticipant={false}
        variant="grid"
        pinned={false}
        tileHeight={180}
      />
    );
    expectAbsent(screen.queryByText('Connection lost'));
  });

  it('shows no mark when the connection is fine', () => {
    tile(person('ana'), 180);
    expectAbsent(screen.queryByText('Poor connection'));
    expectAbsent(screen.queryByText('Connection lost'));
    expectAbsent(screen.queryByRole('img', { name: 'Poor connection' }));
    expectAbsent(screen.queryByRole('img', { name: 'Connection lost' }));
  });
});
