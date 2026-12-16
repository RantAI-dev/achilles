// The part of livekit-client's Room that the recording page uses. A fake room in the tests implements
// it. The live Room is not wired here: src/api/__tests__/livekitImport.test.ts allows a value import of
// livekit-client from one loader file only, so this folder imports nothing from the package as a value.

export type TrackKindName = 'audio' | 'video';
export type TrackSourceName = 'camera' | 'microphone' | 'screen_share' | 'screen_share_audio' | 'unknown';

export interface TrackLike {
  readonly kind: TrackKindName;
  readonly source: TrackSourceName;
  attach(element: HTMLMediaElement): unknown;
  detach(element: HTMLMediaElement): unknown;
}

export interface PublicationLike {
  readonly source: TrackSourceName;
  readonly isSubscribed: boolean;
  readonly isMuted: boolean;
  readonly track: TrackLike | undefined;
}

export interface ParticipantLike {
  readonly identity: string;
  readonly name: string | undefined;
  readonly kind: number;
  readonly trackPublications: ReadonlyMap<string, PublicationLike>;
}

export type RoomListener = (...args: never[]) => void;

export interface RoomLike {
  readonly remoteParticipants: ReadonlyMap<string, ParticipantLike>;
  connect(url: string, token: string, options: { autoSubscribe: boolean }): Promise<unknown>;
  on(event: string, listener: RoomListener): unknown;
  off(event: string, listener: RoomListener): unknown;
}

/** livekit-client's RoomEvent values, written out because the enum is a value import. */
export const ROOM_EVENT = {
  Disconnected: 'disconnected',
  ParticipantConnected: 'participantConnected',
  ParticipantDisconnected: 'participantDisconnected',
  ParticipantNameChanged: 'participantNameChanged',
  TrackSubscribed: 'trackSubscribed',
  TrackUnsubscribed: 'trackUnsubscribed',
  TrackMuted: 'trackMuted',
  TrackUnmuted: 'trackUnmuted',
  ActiveSpeakersChanged: 'activeSpeakersChanged',
} as const;

/** ParticipantInfo_Kind.EGRESS in @livekit/protocol; the recorder's own participant has this kind. */
export const EGRESS_PARTICIPANT_KIND = 2;
