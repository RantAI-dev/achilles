import { Track } from 'livekit-client';
import type { Source } from '../types.ts';

const TRACK_SOURCES: Record<Source, Track.Source> = {
  camera: Track.Source.Camera,
  microphone: Track.Source.Microphone,
  screen_share: Track.Source.ScreenShare,
  screen_share_audio: Track.Source.ScreenShareAudio,
};

export const trackSource = (source: Source): Track.Source => TRACK_SOURCES[source];

export function sourceOf(given: Track.Source): Source {
  const found = (Object.keys(TRACK_SOURCES) as Source[]).find((name) => TRACK_SOURCES[name] === given);
  if (!found) throw new Error(`a track without a known source: ${given}`);
  return found;
}

export const isPicture = (source: Source): boolean => source === 'camera' || source === 'screen_share';
