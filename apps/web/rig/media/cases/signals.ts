/** What people without a browser were told, taken from the messages themselves. */
import type { RigEvent, StateEvent } from '../types.ts';
import { SIGNAL, UNREADABLE } from '../wire/protocol.ts';
import { states } from './checks.ts';
import type { Look, Seen } from './types.ts';

export interface ToldLayer {
  quality: string;
  width: number;
  height: number;
  bitrate: number;
  spatialLayer?: number;
  rid?: string;
}

export interface ToldCodec {
  mimeType: string;
  mid: string;
  cid: string;
  layers?: ToldLayer[];
  videoLayerMode?: string;
}

/** A track in a message of the server, by the names the protocol gives. */
export interface ToldTrack {
  sid: string;
  type: string;
  source: string;
  muted: boolean;
  mimeType: string;
  width?: number;
  height?: number;
  simulcast?: boolean;
  layers?: ToldLayer[];
  codecs?: ToldCodec[];
  mid?: string;
  stream?: string;
}

export interface ToldPerson {
  identity: string;
  sid: string;
  state: string;
  name?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  version?: number;
  tracks: ToldTrack[];
  permission?: { canSubscribe: boolean; canPublish: boolean; canPublishData: boolean };
}

export interface JoinAnswer {
  room?: { name: string; sid: string; departureTimeout: number };
  subscriberPrimary: boolean;
  iceServers: { urls: string[] }[];
  participant?: ToldPerson;
  otherParticipants: ToldPerson[];
  pingInterval: number;
  pingTimeout: number;
}

/** The messages of this name since the last step began. */
export const signals = ({ events, start }: Seen, who: string, name: string): StateEvent[] =>
  states(events, who, `${SIGNAL}${name}`).filter(({ t }) => t >= start);

/** The first one counts, as in the client library. */
export const joinAnswerOf = (seen: Seen, who: string): JoinAnswer | undefined =>
  signals(seen, who, 'join')[0]?.detail as JoinAnswer | undefined;

/** The news about somebody. Everybody is also told about themselves. */
export const newsOf = (seen: Seen, who: string, about: string): ToldPerson[] =>
  signals(seen, who, 'update').flatMap(({ detail }) => detail?.participants as ToldPerson[]).filter(({ identity }) => identity === about);

/** Somebody was told to go for this reason, for good, and then the connection was closed. */
export const sentAway = (who: string, reason: string): Look => (seen) => {
  const all = states(seen.events, who).filter(({ t }) => t >= seen.start);
  const leaveAt = all.findIndex(({ name }) => name === `${SIGNAL}leave`);
  if (leaveAt < 0) return [`${who} was not told to go`];
  const { reason: given, action } = all[leaveAt]!.detail as { reason: string; action: string };
  const closed = all.slice(leaveAt + 1).some(({ name }) => name === `${SIGNAL}closed`);
  return [
    ...(given === reason && action === 'DISCONNECT' ? [] : [`${who} was told ${given}, ${action}`]),
    ...(closed ? [] : [`the connection of ${who} is still open`]),
  ];
};

/** The signalling events of a person on the newest connection, after the last close. */
export const onNewConnection = (events: readonly RigEvent[], who: string): StateEvent[] => {
  const all = states(events, who).filter(({ name }) => name.startsWith(SIGNAL));
  let lastClose = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.name === `${SIGNAL}closed`) {
      lastClose = i;
      break;
    }
  }
  return lastClose < 0 ? all : all.slice(lastClose + 1);
};

/** The candidate in a message of its own, null when it is none. */
function candidateOf({ detail }: StateEvent): string | null {
  try {
    const { candidate } = JSON.parse(String(detail?.candidateInit)) as { candidate?: unknown };
    return typeof candidate === 'string' ? candidate : null;
  } catch {
    return null;
  }
}

/** What the server sent that the client library could not read either. It gives up the connection then. */
export const unreadable = (events: readonly RigEvent[]): string[] =>
  events.flatMap((e) => {
    if (e.k !== 'state') return [];
    if (e.name === UNREADABLE) return [`the server sent ${e.who} ${e.detail?.kind} that are no message`];
    return e.name === `${SIGNAL}trickle` && candidateOf(e) === null ? [`the server sent ${e.who} an ICE candidate that is none`] : [];
  });

/** Addresses under which the server says it can be reached, from its messages and descriptions. */
export function reachable(seen: Seen, who: string): { address: string; port: number }[] {
  const texts = [
    ...signals(seen, who, 'trickle').map((event) => candidateOf(event) ?? ''),
    ...['answer', 'offer'].flatMap((name) => signals(seen, who, name)).flatMap(({ detail }) => String(detail?.sdp).split(/\r?\n/)),
  ];
  return texts.flatMap((text) => {
    const [, address, port] = /candidate:\S+ \d+ \w+ \d+ (\S+) (\d+) typ /.exec(text) ?? [];
    return address ? [{ address, port: Number(port) }] : [];
  });
}

/** An offer of the server and the tracks it has a place for, by their sid. */
export interface Offer {
  id: number;
  tracks: string[];
}

/** The number in the first answer somebody gave, and the offers before and after it, in the order they were told. */
export function aroundAnswer(events: readonly RigEvent[], who: string): { before: Offer[]; answered?: number; after: Offer[] } {
  const all = states(events, who);
  const first = all.findIndex(({ name }) => name === `${SIGNAL}answered`);
  const offers = (some: StateEvent[]) => some.filter(({ name }) => name === `${SIGNAL}offer`)
    .map(({ detail }) => ({ id: Number(detail?.id), tracks: Object.values((detail?.midToTrackId ?? {}) as Record<string, string>) }));
  if (first < 0) return { before: offers(all), after: [] };
  return { before: offers(all.slice(0, first)), answered: Number(all[first]!.detail?.id), after: offers(all.slice(first)) };
}
