import type { Room } from 'livekit-client';

type LiveKitModule = typeof import('livekit-client');
type LocalParticipant = Room['localParticipant'];

/**
 * Capture options for a screen share that also carries its sound (livekit-client 2.25):
 * `systemAudio: 'include'` offers the system sound in the browser's own share dialog, which also
 * asks about sound, so the app adds no checkbox of its own. `selfBrowserSurface: 'exclude'` keeps
 * the sharer's own tab out of the picker, so a tab share cannot loop our own audio back.
 * Echo cancellation, noise suppression and gain control would hollow out music and video sound,
 * so they stay off; stereo keeps film and music as mixed. `restrictOwnAudio` drops our own
 * microphone from the captured stream where the browser honours it.
 * `suppressLocalAudioPlayback` is deliberately not set: the sharer keeps hearing their own sound.
 */
export function screenShareCaptureOptions(): Parameters<LocalParticipant['setScreenShareEnabled']>[1] {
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
export function screenSharePublishOptions(
  lk: LiveKitModule
): Parameters<LocalParticipant['setScreenShareEnabled']>[2] {
  return { audioPreset: lk.AudioPresets.musicStereo, dtx: false, red: false };
}

/**
 * Starts or stops the share. When the browser or the chosen window offers no sound track,
 * livekit-client publishes the video alone, so the share still works, silently.
 * Stopping unpublishes both the screen video and its sound.
 */
export async function setScreenShareWithAudio(
  participant: LocalParticipant,
  lk: LiveKitModule,
  on: boolean
): Promise<void> {
  if (on) {
    await participant.setScreenShareEnabled(true, screenShareCaptureOptions(), screenSharePublishOptions(lk));
  } else {
    await participant.setScreenShareEnabled(false);
  }
}
