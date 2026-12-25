import { openClient } from '../client.ts';
import { SignalRequest, SignalResponse } from '../messages.ts';

/** A message of a server, as bytes: its name and its fields, enums by name. */
export const said = (name: string, fields: object | string): Uint8Array =>
  SignalResponse.fromJson(JSON.parse(JSON.stringify({ [name]: fields }))).toBinary();

export const OFFER = [
  'v=0', 'o=- 7 1 IN IP4 0.0.0.0', 's=-', 't=0 0', 'a=fingerprint:sha-256 00:11', 'a=group:BUNDLE 0 1 2',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', 'a=setup:actpass', 'a=mid:0', 'a=sendrecv', 'a=sctp-port:5000',
  'a=ice-ufrag:theirs', 'a=ice-pwd:theirs', 'a=candidate:1 1 udp 1 10.0.0.1 7882 typ host',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'c=IN IP4 0.0.0.0', 'a=setup:actpass', 'a=mid:1', 'a=rtcp-mux', 'a=rtpmap:96 VP8/90000', 'a=msid:x y', 'a=ssrc:1 cname:x', 'a=sendonly',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=setup:actpass', 'a=mid:2', 'a=rtpmap:111 opus/48000/2', 'a=inactive', '',
].join('\r\n');

export const ENDS = { user: 'ours', password: 'our-password', fingerprint: 'AA:BB' };

/** A client on a line that only remembers. `tick` lets the time between two pings pass. */
export function madeUpClient(holdsAnswers = false, resume?: { pingInterval?: number }) {
  const sent: SignalRequest['message'][] = [];
  const told: { name: string; detail: Record<string, unknown> }[] = [];
  const timers = new Map<number, () => void>();
  const line = {
    closes: 0,
    send: (bytes: Uint8Array) => void sent.push(SignalRequest.fromBinary(bytes).message),
    close: () => void line.closes++,
    every(ms: number, work: () => void) {
      timers.set(ms, work);
      return () => void timers.delete(ms);
    },
    now: () => 1234,
  };
  const client = openClient(line, (name, detail) => void told.push({ name, detail }), ENDS, holdsAnswers, resume);
  return { client, line, sent, told, timers, cases: () => sent.map((message) => message.case) };
}
