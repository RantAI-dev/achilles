import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import type { MediaParticipantState } from '../../../../api/media/mediaSession';
import { StageView } from '../StageView';
import { DEFAULT_STAGE_VIEW } from '../stageLayout';
import { ANA, BUDI, ME, fakeMedia, snapshotOf, userOf } from './stageFixtures';

afterEach(() => {
  cleanup();
});

/**
 * A camera tile must keep its <video> element (and its single attach) when the layout changes
 * kind: joining, leaving, starting or ending a screen share, and resizing must never detach
 * and re-attach the camera track.
 */
function renderStage(
  participants: MediaParticipantState[],
  size: { width: number; height: number },
  session: ReturnType<typeof fakeMedia>['session']
) {
  return render(
    <StageView
      snapshot={snapshotOf(participants)}
      session={session}
      userOf={userOf}
      view={DEFAULT_STAGE_VIEW}
      onViewChange={() => {}}
      size={size}
    />
  );
}

function videoOf(userId: string): HTMLVideoElement | null {
  const tile = screen.getByRole('region', { name: 'Stage' }).querySelector(`[data-participant-id="${userId}"]`);
  return tile ? (tile.querySelector('video') as HTMLVideoElement | null) : null;
}

function cameraAttaches(media: ReturnType<typeof fakeMedia>, identity: string): number {
  return media.attached.filter((a) => a.identity === identity && a.source === 'camera').length;
}

describe('StageTile video stability across layout changes', () => {
  it('keeps the same <video> and one attach across joins, leaves and screen share', () => {
    const media = fakeMedia([ME, ANA, BUDI]);
    const size = { width: 800, height: 500 };

    const view = renderStage([ME], size, media.session);
    const meVideo = videoOf(ME.userId);
    expect(meVideo).not.toBeNull();
    expect(cameraAttaches(media, 'me')).toBe(1);

    view.rerender(
      <StageView snapshot={snapshotOf([ME, ANA])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={size} />
    );
    expect(videoOf(ME.userId)).toBe(meVideo);
    const anaVideo = videoOf(ANA.userId);
    expect(anaVideo).not.toBeNull();
    expect(cameraAttaches(media, 'ana')).toBe(1);

    view.rerender(
      <StageView snapshot={snapshotOf([ME, ANA, BUDI])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={size} />
    );
    expect(videoOf(ME.userId)).toBe(meVideo);
    expect(videoOf(ANA.userId)).toBe(anaVideo);
    expect(cameraAttaches(media, 'me')).toBe(1);
    expect(cameraAttaches(media, 'ana')).toBe(1);
    expect(cameraAttaches(media, 'budi')).toBe(1);

    // Screen share starts (gallery -> screen) and ends (screen -> gallery).
    const sharing = [ME, { ...ANA, screenSharing: true }, BUDI];
    view.rerender(
      <StageView snapshot={snapshotOf(sharing)} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={size} />
    );
    expect(screen.getByRole('region', { name: 'Stage' }).getAttribute('data-layout')).toBe('screen');
    expect(videoOf(ME.userId)).toBe(meVideo);
    expect(videoOf(ANA.userId)).toBe(anaVideo);
    expect(cameraAttaches(media, 'me')).toBe(1);
    expect(cameraAttaches(media, 'ana')).toBe(1);

    view.rerender(
      <StageView snapshot={snapshotOf([ME, ANA, BUDI])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={size} />
    );
    expect(videoOf(ME.userId)).toBe(meVideo);
    expect(videoOf(ANA.userId)).toBe(anaVideo);
    expect(cameraAttaches(media, 'me')).toBe(1);
    expect(cameraAttaches(media, 'ana')).toBe(1);
    expect(media.detached).toBe(1); // the shared screen's own detach, nothing else

    // Leaves back down through speaker to alone.
    view.rerender(
      <StageView snapshot={snapshotOf([ME, ANA])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={size} />
    );
    expect(videoOf(ME.userId)).toBe(meVideo);
    expect(videoOf(ANA.userId)).toBe(anaVideo);

    view.rerender(
      <StageView snapshot={snapshotOf([ME])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={size} />
    );
    expect(videoOf(ME.userId)).toBe(meVideo);
    expect(cameraAttaches(media, 'me')).toBe(1);
    expect(cameraAttaches(media, 'ana')).toBe(1);
    // Detaches so far: the shared screen ending, plus Budi's and Ana's tiles unmounting.
    expect(media.detached).toBe(3);
  });

  it('keeps the same <video> across a grid resize', () => {
    const media = fakeMedia([ME, ANA, BUDI]);
    const view = renderStage([ME, ANA, BUDI], { width: 800, height: 500 }, media.session);
    const anaVideo = videoOf(ANA.userId);
    expect(anaVideo).not.toBeNull();

    view.rerender(
      <StageView snapshot={snapshotOf([ME, ANA, BUDI])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={{ width: 500, height: 800 }} />
    );
    expect(videoOf(ANA.userId)).toBe(anaVideo);
    expect(cameraAttaches(media, 'ana')).toBe(1);
    expect(media.detached).toBe(0);
  });

  it('keeps the local <video> when the phone self view appears at three people', () => {
    const media = fakeMedia([ME, ANA, BUDI]);
    const phone = { width: 400, height: 700 };
    const view = renderStage([ME, ANA], phone, media.session);
    const meVideo = videoOf(ME.userId);
    expect(meVideo).not.toBeNull();

    view.rerender(
      <StageView snapshot={snapshotOf([ME, ANA, BUDI])} session={media.session} userOf={userOf} view={DEFAULT_STAGE_VIEW} onViewChange={() => {}} size={phone} />
    );
    expect(screen.getByRole('region', { name: 'Stage' }).querySelector('[data-phone-self]')).not.toBeNull();
    expect(videoOf(ME.userId)).toBe(meVideo);
    expect(cameraAttaches(media, 'me')).toBe(1);
    expect(media.detached).toBe(0);
  });
});
