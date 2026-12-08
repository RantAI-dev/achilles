import type { components } from '../../api/schema.gen';
import { formatCallDuration } from './callLabels';

type SystemInfo = components['schemas']['SystemInfo'];

export interface CallSystemMessageView {
  /** The sentence shown in the conversation. */
  label: string;
  /** The icon: a video call gets the video icon, everything else the phone icon. */
  media: 'audio' | 'video';
}

/**
 * How a `call_ended` or `call_missed` system message reads in the conversation. The label comes from the
 * payload, not the server's body ("Missed audio call from Sam Rivera."), so the row stays a short line
 * with an icon. Returns null for every other system type.
 */
export function callSystemMessageView(
  system: Pick<SystemInfo, 'type' | 'mediaKind' | 'durationSeconds'> | null | undefined
): CallSystemMessageView | null {
  if (!system) return null;
  const media = system.mediaKind === 'video' ? 'video' : 'audio';

  if (system.type === 'call_ended') {
    const label =
      typeof system.durationSeconds === 'number'
        ? `Call ended · ${formatCallDuration(system.durationSeconds * 1000)}`
        : 'Call ended';
    return { label, media };
  }
  if (system.type === 'call_missed') {
    return { label: media === 'video' ? 'Missed video call' : 'Missed call', media };
  }
  return null;
}
