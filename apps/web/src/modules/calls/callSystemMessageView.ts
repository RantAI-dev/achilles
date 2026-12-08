import type { components } from '../../api/schema.gen';
import { formatCallDuration } from './callLabels';

type SystemInfo = components['schemas']['SystemInfo'];

export interface CallSystemMessageView {
  /** The sentence shown in the conversation. */
  label: string;
  /** The icon: a video call gets the video icon, everything else the phone icon. */
  media: 'audio' | 'video';
}

type Media = CallSystemMessageView['media'];

// The caller (`actorId`) and everyone else read different sentences for the same missed or declined call.
const MISSED_LABELS: Record<'caller' | 'other', Record<Media, string>> = {
  caller: { audio: 'No answer to your audio call', video: 'No answer to your video call' },
  other: { audio: 'You missed an audio call', video: 'You missed a video call' },
};

const DECLINED_LABELS: Record<'caller' | 'other', Record<Media, string>> = {
  caller: { audio: 'Audio call declined', video: 'Video call declined' },
  other: { audio: 'You declined an audio call', video: 'You declined a video call' },
};

/**
 * How a call system message reads for one viewer, in the thread row and in the sidebar preview. The label
 * comes from the payload, not the server's body ("Missed audio call from Sam Rivera."), so the viewer never
 * sees their own name in it. Returns null for every other system type. A missing media kind means audio.
 */
export function callSystemMessageView(
  system: Pick<SystemInfo, 'type' | 'actorId' | 'mediaKind' | 'durationSeconds'> | null | undefined,
  viewerId: string
): CallSystemMessageView | null {
  if (!system) return null;
  const media: Media = system.mediaKind === 'video' ? 'video' : 'audio';
  const role = system.actorId === viewerId ? 'caller' : 'other';

  if (system.type === 'call_ended') {
    const label =
      typeof system.durationSeconds === 'number'
        ? `Call ended · ${formatCallDuration(system.durationSeconds * 1000)}`
        : 'Call ended';
    return { label, media };
  }
  if (system.type === 'call_missed') {
    return { label: MISSED_LABELS[role][media], media };
  }
  if (system.type === 'call_declined') {
    return { label: DECLINED_LABELS[role][media], media };
  }
  return null;
}
