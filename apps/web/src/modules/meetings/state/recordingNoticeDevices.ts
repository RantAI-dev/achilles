// What the recording notice does with the devices: they stay as they are when the recorder leaves a person out until
// Stay, and the page turns them off until Stay otherwise.
import type { MediaSession } from '../../../api/media/mediaSession';
import { disableLocalSessionTracks } from './consentSessionTracks';
import type { RecordingConsentPrompt, SessionConsentState } from './recordingConsentFlow';
import type { LivekitRunTracker } from './recordingConsentRunTracker';
import { isSaidOptInSince } from './recordingNaming';
import type { EffectiveActiveRecording } from './recordingState';

/**
 * For somebody who is in the meeting: does the recorder leave them out until Stay? Only a recording that the server
 * names has the value; the room's flag alone does not. Once the room records again, only a word newer than its last stop
 * counts.
 */
export function leavesOutInRoom(
  effective: EffectiveActiveRecording,
  room: { epoch: number; meetingId: string; tracker: LivekitRunTracker }
): boolean {
  const isOptIn = effective.recordingId !== null && effective.activeRecording?.isOptIn === true;
  return isOptIn && isSaidOptInSince(room.epoch, room.meetingId, effective.recordingId!, room.tracker.outdatedSeq);
}

/**
 * The open notice as the recording that runs now wants it. After a cut the devices wait for the server's answer, and that
 * answer may give them back. Once they went off for the notice itself, only Stay does.
 */
export function fitNoticeToRecorder(
  prompt: RecordingConsentPrompt,
  recordingId: string | null,
  leavesOut: boolean,
  isWaiting: boolean
): RecordingConsentPrompt {
  // Before the join there is no device to give back.
  if (prompt.reason === 'pre_join' || prompt.reason === 'lobby' || prompt.reason === 'post_join') return prompt;
  if (prompt.isOffUntilStay || (leavesOut ? prompt.leftOutUntilStay : isWaiting && !prompt.leftOutUntilStay)) return prompt;
  if (!leavesOut) return { ...prompt, leftOutUntilStay: false, isOffUntilStay: !isWaiting };
  // From here it is a notice like any other in the meeting: it follows the recording and closes when that ends.
  return {
    ...prompt, recordingId, reason: 'live_start', leftOutUntilStay: true,
    willEnableMic: false, willEnableCamera: false, screenShareStopped: false,
  };
}

/**
 * Turns the devices off and remembers that they are on their way off. `every` is for the moment from which nothing may go
 * out. A snapshot must not ask for it: each call brings a new snapshot, so it would never end.
 */
export function turnDevicesOff(session: MediaSession, consent: SessionConsentState, every = false): void {
  const off = disableLocalSessionTracks(session, { every });
  const all = Promise.all([consent.turningOff, off]).then(() => {
    if (consent.turningOff === all) consent.turningOff = null;
  });
  consent.turningOff = all;
}
