/**
 * Descriptions of a client that has no media. A server takes them, and only the connection that they
 * promise never comes.
 */
import { randomBytes } from 'node:crypto';

const COPIED = ['mid', 'rtpmap', 'fmtp', 'rtcp-fb', 'extmap', 'rtcp-mux', 'rtcp-rsize', 'sctp-port', 'max-message-size'];
/** Seen from the other side, by somebody who never sends. */
const RECEIVES: Record<string, string> = { sendrecv: 'recvonly', sendonly: 'recvonly', recvonly: 'inactive', inactive: 'inactive' };

/** One for each connection: a new one would ask the server to start the connection again. */
export interface Ends {
  user: string;
  password: string;
  fingerprint: string;
}

export const madeUpEnds = (): Ends => ({
  user: randomBytes(4).toString('hex'),
  password: randomBytes(16).toString('hex'),
  fingerprint: randomBytes(32).toString('hex').toUpperCase().match(/../g)!.join(':'),
});

const endLines = ({ user, password, fingerprint }: Ends, setup: 'actpass' | 'active') =>
  [`a=ice-ufrag:${user}`, `a=ice-pwd:${password}`, `a=fingerprint:sha-256 ${fingerprint}`, `a=setup:${setup}`];
const start = (group: string) => ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', group];
const text = (lines: string[]) => `${lines.join('\r\n')}\r\n`;

/** Offers a data channel and nothing else, which is enough for a server to say where it can be reached. */
export const madeUpOffer = (ends: Ends): string => text([
  ...start('a=group:BUNDLE 0'),
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  ...endLines(ends, 'actpass'),
  'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144',
]);

/** Takes everything that is offered and sends nothing. */
export function madeUpAnswer(offer: string, ends: Ends): string {
  const [session = '', ...sections] = offer.split(/^(?=m=)/m);
  const group = /^a=group:BUNDLE.*$/m.exec(session)?.[0].trim() ?? 'a=group:BUNDLE';
  const answered = sections.flatMap((section) => {
    const [media = '', ...lines] = section.split(/\r?\n/).filter(Boolean);
    const nameOf = (line: string) => /^a=([\w-]+)/.exec(line)?.[1] ?? '';
    const direction = lines.map(nameOf).find((name) => name in RECEIVES);
    return [
      media, 'c=IN IP4 0.0.0.0', ...endLines(ends, 'active'),
      ...lines.filter((line) => COPIED.includes(nameOf(line))),
      ...(direction ? [`a=${RECEIVES[direction]}`] : []),
    ];
  });
  return text([...start(group), ...answered]);
}
