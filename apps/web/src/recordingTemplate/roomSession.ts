import { createAudioSinks } from './audioSinks';
import { buildFrame, EMPTY_FRAME, type RecordingFrame } from './recordingFrame';
import { createRecordingSignals } from './recordingSignals';
import {
  ROOM_EVENT,
  type ParticipantLike,
  type RoomListener,
  type RoomLike,
  type TrackLike,
} from './roomLike';

export type ViewState =
  | { phase: 'connecting' }
  | { phase: 'live'; frame: RecordingFrame }
  | { phase: 'ended'; frame: RecordingFrame }
  | { phase: 'error'; reason: string };

export const CONNECT_FAILED_REASON = 'Could not join the meeting.';

export interface RoomSessionOptions {
  room: RoomLike;
  url: string;
  token: string;
  /** Where the audio elements go. */
  container: HTMLElement;
  log: (line: string) => void;
  reportError: (message: string) => void;
  waitForPaint: () => Promise<void>;
  onState: (state: ViewState) => void;
}

/**
 * Connects the room, shows its participants and signals Egress. Returns the function that stops it.
 * Nothing it reports contains the URL or the token: a failed connect logs the error's name only.
 */
export function startRoomSession(options: RoomSessionOptions): () => void {
  const { room, url, token, container, log, reportError, waitForPaint, onState } = options;
  const signals = createRecordingSignals(log);
  const audio = createAudioSinks(container);

  let disposed = false;
  let connected = false;
  let ended = false;
  let speakerIdentity: string | null = null;
  let frame: RecordingFrame = EMPTY_FRAME;

  const publish = (): void => {
    if (disposed || !connected || ended) return;
    frame = buildFrame(room, speakerIdentity);
    onState({ phase: 'live', frame });
  };
  const onTrackSubscribed = (track: TrackLike): void => {
    audio.attachTrack(track);
    publish();
  };
  const onTrackUnsubscribed = (track: TrackLike): void => {
    audio.detachTrack(track);
    publish();
  };
  const onActiveSpeakers = (speakers: ParticipantLike[]): void => {
    // Silence keeps the mark on the last speaker, so only a non-empty list moves it.
    const first = speakers[0];
    if (first) speakerIdentity = first.identity;
    publish();
  };
  const onDisconnected = (): void => {
    if (disposed || !connected || ended) return;
    ended = true;
    signals.end();
    onState({ phase: 'ended', frame });
  };

  const listeners: Array<[string, RoomListener]> = [
    [ROOM_EVENT.ParticipantConnected, publish],
    [ROOM_EVENT.ParticipantDisconnected, publish],
    [ROOM_EVENT.ParticipantNameChanged, publish],
    [ROOM_EVENT.TrackMuted, publish],
    [ROOM_EVENT.TrackUnmuted, publish],
    [ROOM_EVENT.TrackSubscribed, onTrackSubscribed],
    [ROOM_EVENT.TrackUnsubscribed, onTrackUnsubscribed],
    [ROOM_EVENT.ActiveSpeakersChanged, onActiveSpeakers],
    [ROOM_EVENT.Disconnected, onDisconnected],
  ];
  for (const [event, listener] of listeners) room.on(event, listener);

  const start = async (): Promise<void> => {
    try {
      await room.connect(url, token, { autoSubscribe: true });
    } catch (error) {
      if (disposed) return;
      reportError(`recording template: connect failed (${errorName(error)})`);
      onState({ phase: 'error', reason: CONNECT_FAILED_REASON });
      return;
    }
    if (disposed) return;
    connected = true;
    audio.attachSubscribed(room);
    publish();
    // Egress starts only once the first frame with the participants is on screen.
    await waitForPaint();
    if (disposed || ended) return;
    signals.start();
  };
  void start();

  return () => {
    if (disposed) return;
    disposed = true;
    for (const [event, listener] of listeners) room.off(event, listener);
    audio.dispose();
  };
}

/** The error's name when it is a plain word, so an error message that carries a URL never reaches a log. */
function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9_]{0,40}$/u.test(name) ? name : 'unknown';
}
