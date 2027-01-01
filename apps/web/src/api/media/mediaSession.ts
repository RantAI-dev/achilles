// The media side of a meeting, behind one interface (docs/calendar-meetings.md "Two doors and the
// gate"). Door 2 connects to LiveKit (./livekitSession.ts, which loads `livekit-client` on first use);
// Door 1 and hybrid run the simulated stage from src/demo/media/. UI components never check which.

/** A reaction everyone in the room sees for a few seconds. */
export const MEETING_REACTIONS = ['👍', '👏', '🎉', '❤️', '😂', '😮'] as const;
export type MeetingReaction = (typeof MEETING_REACTIONS)[number];

/** Data-message topics on the room; tokens carry `canPublishData` but no metadata grant. */
export const MEDIA_TOPICS = {
  hand: 'achilles.hand',
  reaction: 'achilles.reaction',
  presence: 'achilles.presence',
} as const;

export type MediaConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

/** Why the session ended, when it was not the local user's own `leave()`. */
export type MediaDisconnectReason = 'left' | 'removed' | 'room_closed' | 'network' | 'unknown';

export type MediaTrackSource = 'camera' | 'microphone' | 'screen_share' | 'screen_share_audio';

/** One person on the stage, local or remote. `userId` comes from the token identity's metadata. */
export interface MediaParticipantState {
  /** LiveKit identity (Door 2) or the simulated identity (Door 1). Stable for the session. */
  identity: string;
  userId: string;
  isLocal: boolean;
  micOn: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
  /** The shared screen also carries its sound. False on the demo door, which captures no sound. */
  screenShareAudioOn: boolean;
  isSpeaking: boolean;
  handRaised: boolean;
  /** A sustained poor or lost connection, once the timers in connectionQuality.ts have settled. */
  connectionQuality?: 'poor' | 'lost';
}

export interface MediaReactionEvent {
  /** Unique per event, so the UI can key and expire it. */
  id: string;
  identity: string;
  userId: string;
  reaction: MeetingReaction;
  at: number;
}

/** Everything the stage renders. A new object on every change, so it works with useSyncExternalStore. */
export interface MediaSessionSnapshot {
  connection: MediaConnectionState;
  participants: MediaParticipantState[];
  /** The newest reactions, oldest first, at most 20. */
  reactions: MediaReactionEvent[];
  /** Set once when a host mute (server side) turned the local microphone off; cleared by setMicrophone(true). */
  mutedByHost: boolean;
  disconnectReason: MediaDisconnectReason | null;
  /** Room-level recording flag from LiveKit (`room.isRecording`) or demo store. */
  isRecording?: boolean;
  /** Monotonic counter incremented after a LiveKit reconnect, so consent checks run again. */
  reconnectEpoch?: number;
  /** The media server's id of this connection: kept on a resume, new after a full reconnect or a rejoin. */
  connectionId?: string;
}

/** The device kinds the control bar can switch. */
export type MediaDeviceKindIn = 'audioinput' | 'videoinput';

export interface MediaDeviceOption {
  deviceId: string;
  /** Never empty: an unnamed device becomes "Microphone 1" or "Camera 1". */
  label: string;
}

/** The devices that were on and could not send again, so the session turned them off. */
export interface DevicesNotBack {
  mic: boolean;
  camera: boolean;
  screenShare: boolean;
}

export interface MediaSession {
  getSnapshot(): MediaSessionSnapshot;
  /** Calls `listener` after every snapshot change. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  setMicrophone(on: boolean): Promise<void>;
  setCamera(on: boolean): Promise<void>;
  setScreenShare(on: boolean): Promise<void>;
  setHandRaised(raised: boolean): Promise<void>;
  sendReaction(reaction: MeetingReaction): Promise<void>;
  /**
   * Renders one participant's track into `element` (a <video> for camera and screen_share, an
   * <audio> for microphone and screen_share_audio). Returns the detach function. The simulated
   * stage draws a placeholder.
   */
  attach(identity: string, source: MediaTrackSource, element: HTMLMediaElement): () => void;
  /** Optional: the input devices of one kind. Without it the control bar shows no device chevron. */
  listDevices?(kind: MediaDeviceKindIn): Promise<MediaDeviceOption[]>;
  /** Optional: the device id in use for one kind, when known. */
  getActiveDevice?(kind: MediaDeviceKindIn): string | undefined;
  /** Optional: switches the input device of one kind. */
  switchDevice?(kind: MediaDeviceKindIn, deviceId: string): Promise<void>;
  /**
   * Optional: what the local devices send stops at once, with no device turned off, until `resumeSending` with the
   * same `hold`. With several holds it goes on after the last one. `resumeSending` is safe to call twice, and without a pause.
   * It answers with the devices that did not send again and are off now, if any.
   */
  pauseSending?(hold: object): Promise<void>;
  resumeSending?(hold: object): Promise<DevicesNotBack | undefined>;
  /**
   * Optional: a device that was asked to go off sends nothing from here on, also while the client is still turning it
   * off and when that fails, until it is turned on again. When it fails the snapshot says off all the same.
   */
  stopTurnedOff?(): void;
  /** Disconnects and stops local tracks. Safe to call twice. */
  leave(): Promise<void>;
}

export interface DeviceChoice {
  readonly micOn: boolean;
  readonly cameraOn: boolean;
}

/** The switches before a call. Each read gives what they show then, so keep the object and not a copy of it. */
export interface LiveDeviceChoice extends DeviceChoice {
  /** Calls `listener` after every change. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

export interface MediaConnectOptions {
  /** From `POST /v1/meetings/{id}/join`; used once, right away (the token lives 60 s). */
  serverUrl: string;
  token: string;
  identity: string;
  userId: string;
  meetingId: string;
  /** The devices that the call opens with, unless `deviceChoice` says what is wanted by then. */
  micOn: boolean;
  cameraOn: boolean;
  /** Read when a device is about to go on, and followed until the call is open. */
  deviceChoice?: LiveDeviceChoice;
  /**
   * Roster lookup for presence hints: a sender identity seen before LiveKit connects it maps to
   * its userId, or `null` when the identity is not an invited participant. Read on every hint, so
   * it follows detail refetches. Absent means no early hint is trusted.
   */
  resolveParticipant?: (identity: string) => string | null;
  /** When true and the room has an active unconsented recording, skip auto-enabling mic and camera. */
  suppressAutoPublishIfRecording?: boolean;
  /**
   * Asked before a device is published, and with `afterReconnect` as a full reconnect begins and as the connection
   * comes back. On false the session turns the devices off, and it does so before it raises `reconnectEpoch`.
   */
  isRecordingConsented?: (roomIsRecording?: boolean, afterReconnect?: boolean) => boolean;
}

export interface MediaSessionAdapter {
  connect(options: MediaConnectOptions): Promise<MediaSession>;
}
