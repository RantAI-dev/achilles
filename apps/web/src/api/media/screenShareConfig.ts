/**
 * Capture and publish options for a screen share that also carries its sound, plus the on/off
 * switch. This file names no LiveKit types: `livekit-client` is loaded on demand by the session
 * alone (see __tests__/livekitImport.test.ts), so the shapes here are structural and the session
 * passes its loaded module's stereo preset in.
 */

/** The part of the local participant the share switch needs. */
export interface ScreenShareParticipant {
  setScreenShareEnabled(enabled: boolean, capture?: ScreenShareCapture, publish?: ScreenSharePublish): Promise<unknown>;
}

export interface ScreenShareCapture {
  audio: {
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
    channelCount: number;
    restrictOwnAudio: boolean;
  };
  systemAudio: 'include';
  selfBrowserSurface: 'exclude';
}

/** The stereo preset's shape, as the client defines it: a bitrate cap, priority left to the client. */
export interface ScreenShareAudioPreset {
  maxBitrate: number;
}

export interface ScreenSharePublish {
  audioPreset: ScreenShareAudioPreset;
  dtx: boolean;
  red: boolean;
}

/**
 * `systemAudio: 'include'` offers the system sound in the browser's own share dialog, which also
 * asks about sound, so the app adds no checkbox of its own. `selfBrowserSurface: 'exclude'` keeps
 * the sharer's own tab out of the picker, so a tab share cannot loop our own audio back.
 * Echo cancellation, noise suppression and gain control would hollow out music and video sound,
 * so they stay off; stereo keeps film and music as mixed. `restrictOwnAudio` drops our own
 * microphone from the captured stream where the browser honours it.
 * Local playback suppression is deliberately not set: the sharer keeps hearing their own sound.
 * Every option name here exists in livekit-client 2.25's ScreenShareCaptureOptions.
 */
export function screenShareCaptureOptions(): ScreenShareCapture {
  return {
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
      restrictOwnAudio: true,
    },
    systemAudio: 'include',
    selfBrowserSurface: 'exclude',
  };
}

/** Publish options for the shared sound: stereo music preset, never DTX or RED, so quiet parts survive. */
export function screenSharePublishOptions(musicStereo: ScreenShareAudioPreset): ScreenSharePublish {
  return { audioPreset: musicStereo, dtx: false, red: false };
}

/**
 * Starts or stops the share. When the browser or the chosen window offers no sound track,
 * the client publishes the video alone, so the share still works, silently.
 * Stopping unpublishes both the screen video and its sound.
 */
export async function setScreenShareWithAudio(
  participant: ScreenShareParticipant,
  musicStereo: ScreenShareAudioPreset,
  on: boolean
): Promise<void> {
  if (on) {
    await participant.setScreenShareEnabled(true, screenShareCaptureOptions(), screenSharePublishOptions(musicStereo));
  } else {
    await participant.setScreenShareEnabled(false);
  }
}
