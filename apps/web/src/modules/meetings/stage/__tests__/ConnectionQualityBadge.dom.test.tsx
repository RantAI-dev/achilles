import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { ConnectionQualityBadge } from '../ConnectionQualityBadge';
import { StageTile } from '../StageTile';
import { fakeMedia, person, userFor } from './stageFixtures';

afterEach(() => {
  cleanup();
});

describe('ConnectionQualityBadge', () => {
  it('names another person poor connection, quietly', () => {
    render(<ConnectionQualityBadge quality="poor" isLocal={false} />);
    const badge = screen.getByLabelText('Poor connection');
    expect(screen.getByText('Poor connection')).toBeTruthy();
    expect(badge.getAttribute('aria-live')).toBeNull();
  });

  it('names another person lost connection, quietly', () => {
    render(<ConnectionQualityBadge quality="lost" isLocal={false} />);
    expect(screen.getByText('Connection lost')).toBeTruthy();
    expect(screen.getByLabelText('Connection lost').getAttribute('aria-live')).toBeNull();
  });

  it('names your own poor connection and announces it politely', () => {
    render(<ConnectionQualityBadge quality="poor" isLocal={true} />);
    const badge = screen.getByLabelText('Your connection is poor');
    expect(screen.getByText('Your connection is poor')).toBeTruthy();
    expect(badge.getAttribute('aria-live')).toBe('polite');
  });

  it('names your own lost connection and announces it politely', () => {
    render(<ConnectionQualityBadge quality="lost" isLocal={true} />);
    const badge = screen.getByLabelText('Connection lost');
    expect(screen.getByText('Connection lost')).toBeTruthy();
    expect(badge.getAttribute('aria-live')).toBe('polite');
  });

  it('shows the icon alone on a small tile', () => {
    render(<ConnectionQualityBadge quality="poor" isLocal={false} iconOnly />);
    expect(screen.getByLabelText('Poor connection')).toBeTruthy();
    expect(screen.queryByText('Poor connection')).toBeNull();
  });
});

describe('StageTile connection quality', () => {
  function tile(participant: ReturnType<typeof person>, tileHeight?: number, variant: 'grid' | 'strip' = 'grid') {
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
      />
    );
  }

  it('shows the mark with its words on a full-size tile', () => {
    tile(person('ana', { connectionQuality: 'poor' }), 180);
    expect(screen.getByText('Poor connection')).toBeTruthy();
  });

  it('shows only the icon on a small tile', () => {
    tile(person('ana', { connectionQuality: 'lost' }), 60, 'strip');
    expect(screen.getByLabelText('Connection lost')).toBeTruthy();
    expect(screen.queryByText('Connection lost')).toBeNull();
  });

  it('shows your own lost mark on your tile, announced politely', () => {
    tile(person('me', { isLocal: true, connectionQuality: 'lost' }), 180);
    expect(screen.getByLabelText('Connection lost').getAttribute('aria-live')).toBe('polite');
  });

  it('shows no mark when the connection is fine', () => {
    tile(person('ana'), 180);
    expect(screen.queryByLabelText('Poor connection')).toBeNull();
    expect(screen.queryByLabelText('Connection lost')).toBeNull();
  });
});
