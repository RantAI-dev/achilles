import { describe, expect, it } from 'bun:test';
import {
  screenShareCaptureOptions,
  screenSharePublishOptions,
  setScreenShareWithAudio,
} from '../screenShareConfig';

const MUSIC_STEREO = { maxBitrate: 64000 } as const;

describe('screenShareCaptureOptions', () => {
  it('captures the system sound in stereo, without processing, and never our own tab', () => {
    expect(screenShareCaptureOptions()).toEqual({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        restrictOwnAudio: true,
      },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
    });
  });

  it('does not set suppressLocalAudioPlayback, so the sharer keeps hearing their sound', () => {
    expect(screenShareCaptureOptions()).not.toHaveProperty('suppressLocalAudioPlayback');
  });
});

describe('screenSharePublishOptions', () => {
  it('publishes with the stereo music preset and no DTX or RED', () => {
    expect(screenSharePublishOptions(MUSIC_STEREO)).toEqual({
      audioPreset: MUSIC_STEREO,
      dtx: false,
      red: false,
    });
  });
});

describe('setScreenShareWithAudio', () => {
  it('starts the share with the capture and publish options', async () => {
    const calls: unknown[][] = [];
    const participant = {
      setScreenShareEnabled: async (...args: unknown[]) => {
        calls.push(args);
        return undefined;
      },
    };
    await setScreenShareWithAudio(participant, MUSIC_STEREO, true);
    expect(calls).toEqual([[true, screenShareCaptureOptions(), screenSharePublishOptions(MUSIC_STEREO)]]);
  });

  it('stops the share with a bare false, which unpublishes video and sound together', async () => {
    const calls: unknown[][] = [];
    const participant = {
      setScreenShareEnabled: async (...args: unknown[]) => {
        calls.push(args);
        return undefined;
      },
    };
    await setScreenShareWithAudio(participant, MUSIC_STEREO, false);
    expect(calls).toEqual([[false]]);
  });

  it('resolves when the browser gave the share no sound track', async () => {
    // A window share in a browser without tab audio: the client publishes the video alone.
    const participant = {
      setScreenShareEnabled: async () => undefined,
    };
    await expect(setScreenShareWithAudio(participant, MUSIC_STEREO, true)).resolves.toBeUndefined();
  });
});
