import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../../test/expectAbsent';
import { ScreenShareView } from '../ScreenShareView';
import { ME, fakeMedia, person } from './stageFixtures';

afterEach(() => {
  cleanup();
});

describe('ScreenShareView', () => {
  it('shows a remote screen with the sharer label and attaches screen_share', () => {
    const sharer = person('ana', { screenSharing: true });
    const media = fakeMedia([sharer]);
    const { container } = render(
      <ScreenShareView screen={sharer} sharerName="Ana Putri" session={media.session} width={400} height={300} />
    );
    expect(screen.getByText('Ana Putri is presenting')).toBeTruthy();
    expect(container.querySelector('[data-slot="screen"]')).not.toBeNull();
    expect(media.attached.map((a) => [a.identity, a.source])).toEqual([['ana', 'screen_share']]);
  });

  it('fits the video at its own ratio inside the area', () => {
    const sharer = person('ana', { screenSharing: true });
    const media = fakeMedia([sharer]);
    const { container } = render(
      <ScreenShareView screen={sharer} sharerName="Ana Putri" session={media.session} width={400} height={300} />
    );
    const video = container.querySelector('video') as HTMLVideoElement;
    // A 2:1 screen in a 400 x 300 area is 400 x 200, centred.
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 2000 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 1000 });
    fireEvent(video, new Event('loadedmetadata'));
    expect(video.style.width).toBe('400px');
    expect(video.style.height).toBe('200px');
    expect(video.className).toContain('object-contain');
  });

  it('falls back to filling the area when the size is not measured yet', () => {
    const sharer = person('ana', { screenSharing: true });
    const media = fakeMedia([sharer]);
    const { container } = render(
      <ScreenShareView screen={sharer} sharerName="Ana Putri" session={media.session} width={0} height={0} />
    );
    const video = container.querySelector('video') as HTMLVideoElement;
    expect(video.className).toContain('inset-0');
    expect(video.style.width).toBe('');
  });

  it('tells the local sharer when the share carries sound, and only then', () => {
    const silent = { ...ME, screenSharing: true, screenShareAudioOn: false };
    const silentMedia = fakeMedia([silent]);
    const silentView = render(
      <ScreenShareView screen={silent} sharerName="Alex Rahman" session={silentMedia.session} width={400} height={300} />
    );
    expectAbsent(screen.queryByText('Sharing with audio'));
    silentView.unmount();

    const sounding = { ...ME, screenSharing: true, screenShareAudioOn: true };
    const soundingMedia = fakeMedia([sounding]);
    render(
      <ScreenShareView screen={sounding} sharerName="Alex Rahman" session={soundingMedia.session} width={400} height={300} />
    );
    expect(screen.getByText('Sharing with audio')).toBeTruthy();
  });

  it('shows "You are presenting" with Stop sharing for the local sharer, and never their own screen', () => {
    const me = { ...ME, screenSharing: true };
    const media = fakeMedia([me]);
    const { container } = render(
      <ScreenShareView screen={me} sharerName="Alex Rahman" session={media.session} width={400} height={300} />
    );
    expect(screen.getByText('You are presenting')).toBeTruthy();
    expectAbsent(container.querySelector('video'));
    expect(media.attached).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));
    expect(media.screenShare).toEqual([false]);
  });
});
