/** The only file that knows the bytes of the signalling. */
// Not in package.json: livekit-client depends on it, and the rig has to speak the version that library speaks.
import {
  AddTrackRequest, ClientInfo, ClientInfo_SDK, ConnectionSettings, DisconnectReason, JoinRequest, LeaveRequest, LeaveRequest_Action, Ping, protoInt64,
  SessionDescription, SignalRequest, SignalResponse, TrackSource, TrackType, UpdateSubscription, UpdateTrackSettings, VideoQuality, WrappedJoinRequest,
} from '@livekit/protocol';

/** For the tests, which play the server. */
export { JoinRequest, SignalRequest, SignalResponse, WrappedJoinRequest };

/** One message of the server: its name in the protocol and its fields as JSON, enums by name. */
export interface Told {
  name: string;
  detail: Record<string, unknown>;
}

export interface Description {
  type: 'offer' | 'answer';
  sdp: string;
  /** Number of the offer. An answer carries that of the offer it belongs to. */
  id: number;
}

/** What the client library of our product says of itself. The server decides by it what it may use. */
const PROTOCOL = 18;
const VERSION = '2.25.0';

/** The parameter in which the client library sends everything about a join but the token. */
export function joinRequest(offer?: Description, autoSubscribe = true): string {
  const request = new JoinRequest({
    clientInfo: new ClientInfo({ sdk: ClientInfo_SDK.JS, protocol: PROTOCOL, version: VERSION }),
    connectionSettings: new ConnectionSettings({ autoSubscribe, adaptiveStream: true }),
    publisherOffer: offer && new SessionDescription(offer),
  });
  const bytes = Buffer.from(new WrappedJoinRequest({ joinRequest: request.toBinary() }).toBinary());
  // With its padding, as the client library sends it. base64url would leave it out.
  return bytes.toString('base64').replaceAll('+', '-').replaceAll('/', '_');
}

/** The same for the older address, on which the server makes offers of its own. */
export const joinParameters = { sdk: 'js', protocol: String(PROTOCOL), version: VERSION, auto_subscribe: '1' };

export const joinParametersFor = (autoSubscribe = true) => ({
  ...joinParameters,
  auto_subscribe: autoSubscribe ? '1' : '0',
});

const bytesOf = (message: SignalRequest['message']): Uint8Array => new SignalRequest({ message }).toBinary();

export const describe = ({ type, ...rest }: Description): Uint8Array =>
  bytesOf({ case: type, value: new SessionDescription({ type, ...rest }) });

/** Two messages, as the client library sends them: old servers know only the first. */
export const pings = (now: number): Uint8Array[] => [
  bytesOf({ case: 'ping', value: protoInt64.parse(now) }),
  bytesOf({ case: 'pingReq', value: new Ping({ timestamp: protoInt64.parse(now) }) }),
];

export const subscribeTo = (trackSids: string[]): Uint8Array =>
  bytesOf({ case: 'subscription', value: new UpdateSubscription({ trackSids, subscribe: true }) });

export const trackSettings = (
  trackSids: string[],
  settings: { width: number; height: number; quality?: 'LOW' | 'MEDIUM' | 'HIGH' },
): Uint8Array =>
  bytesOf({
    case: 'trackSetting',
    value: new UpdateTrackSettings({
      trackSids,
      width: settings.width,
      height: settings.height,
      quality: settings.quality ? VideoQuality[settings.quality] : VideoQuality.HIGH,
    }),
  });

export const announceTrack = (cid: string, kind: 'audio' | 'video' = 'video', source: 'camera' | 'microphone' = 'camera'): Uint8Array =>
  bytesOf({
    case: 'addTrack',
    value: new AddTrackRequest({
      cid,
      type: kind === 'video' ? TrackType.VIDEO : TrackType.AUDIO,
      source: source === 'camera' ? TrackSource.CAMERA : TrackSource.MICROPHONE,
      width: kind === 'video' ? 640 : 0,
      height: kind === 'video' ? 360 : 0,
    }),
  });

export const goodbye = (): Uint8Array =>
  bytesOf({ case: 'leave', value: new LeaveRequest({ reason: DisconnectReason.CLIENT_INITIATED, action: LeaveRequest_Action.DISCONNECT }) });

/** Text is read as JSON, as the client library does. Throws for what is no message. */
export function read(frame: Uint8Array | string): Told {
  const message = typeof frame === 'string' ? SignalResponse.fromJson(JSON.parse(frame), { ignoreUnknownFields: true }) : SignalResponse.fromBinary(frame);
  const json = message.toJson({ emitDefaultValues: true }) as Record<string, unknown>;
  const [name, value] = Object.entries(json)[0] ?? ['unknown', {}];
  const isObject = typeof value === 'object' && value !== null;
  return { name, detail: isObject ? (value as Record<string, unknown>) : { value } };
}
