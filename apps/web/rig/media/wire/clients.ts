/** Everyone without a browser. Built into one file for the driver, which has no packages. */
import type { RigEvent } from '../types.ts';
import { addressOf } from './addresses.ts';
import { openClient, type Client } from './client.ts';
import { knock } from './knock.ts';
import { KNOCKED, type WireCall, type WireCommands } from './protocol.ts';
import { madeUpEnds, madeUpOffer } from './sdp.ts';

const ANSWER_MS = 5000;

/** `connect` is another one only in a test. */
export function openClients(server: string, emit: (event: RigEvent) => void, connect = (url: URL) => new WebSocket(url)) {
  const clients = new Map<string, Client>();

  const tell = (who: string, name: string, detail: Record<string, unknown>) => emit({ k: 'state', t: Date.now(), who, name, detail });

  async function join(who: string, { address, token, offers, holdsAnswers, autoSubscribe = true }: WireCommands['join']['needs']) {
    clients.get(who)?.leave();
    const ends = madeUpEnds();
    const url = addressOf(server, address, 'join', token, offers ? { type: 'offer', sdp: madeUpOffer(ends), id: 1 } : undefined, autoSubscribe);
    url.protocol = 'ws:';
    const socket = connect(url);
    socket.binaryType = 'arraybuffer';
    const client = openClient(
      {
        send: (bytes) => void (socket.readyState === WebSocket.OPEN && socket.send(new Uint8Array(bytes))),
        close: () => socket.close(1000),
        now: () => Date.now(),
        every(ms, work) {
          const timer = setInterval(work, ms);
          return () => clearInterval(timer);
        },
      },
      (name, detail) => tell(who, name, detail),
      ends,
      holdsAnswers,
    );
    socket.onmessage = ({ data }) => client.hear(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer));
    socket.onclose = ({ code, reason }) => client.closed(code, reason);
    clients.set(who, client);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error(`no answer to the join in ${ANSWER_MS / 1000} s`)), ANSWER_MS);
    });
    return Promise.race([client.joined, late]).finally(() => clearTimeout(timer));
  }

  return async (who: string, call: WireCall): Promise<unknown> => {
    if (call.do === 'join') return join(who, call.with);
    if (call.do === 'knock') {
      const { address, at, token, about } = call.with;
      const url = addressOf(server, address, at, token);
      const status = at === 'join' ? await knock(url, ANSWER_MS) : (await fetch(url, { signal: AbortSignal.timeout(ANSWER_MS) })).status;
      tell(who, KNOCKED, { address, at, about, status });
      return { status } satisfies WireCommands['knock']['gives'];
    }
    const client = clients.get(who);
    if (call.do === 'leave') client?.leave();
    else if (!client) throw new Error(`${who} is in no room`);
    else if (call.do === 'answers') client.answers(call.with.on);
    else if (call.do === 'settings') client.settings(call.with.tracks, call.with);
    else if (call.do === 'announce') client.announce(call.with.cid, call.with.kind, call.with.source);
    else client.subscribe(call.with.tracks);
    return null;
  };
}

export type OpenClients = typeof openClients;
