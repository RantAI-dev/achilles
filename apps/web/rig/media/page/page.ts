/** The page of one person: joins, sends a picture and a sound that carry numbers, and measures what arrives. */
import { version } from 'livekit-client';
import { openPageLink } from '../driver/pageLink.ts';
import { startAudio } from './audio.ts';
import { loopback } from './loopback.ts';
import { joinRoom, type Stay } from './room.ts';
import { startSending } from './sending.ts';
import { watchStalls } from './stalls.ts';
import { startWatching } from './watching.ts';

const PLACES = 4;

let stay: Stay | undefined;
const inRoom = () => {
  if (!stay) throw new Error('not in a room');
  return stay;
};

const { who, emit } = openPageLink({
  async join(needs) {
    const { watching, sending } = await ready(needs.places);
    stay = await joinRoom(who, needs, watching, sending, emit);
    return stay.joined;
  },
  publish: (needs) => inRoom().publish(needs),
  mute: (needs) => inRoom().mute(needs),
  unpublish: (needs) => inRoom().unpublish(needs),
  subscribe: (needs) => inRoom().subscribe(needs),
  sendData: (needs) => inRoom().sendData(needs),
  show: (needs) => inRoom().show(needs),
  look: () => inRoom().look(),
  describe: () => inRoom().describe(),
  talk: (needs) => inRoom().talk(needs),
  simulate: (needs) => inRoom().simulate(needs),
  holdSignal: (needs) => inRoom().holdSignal(needs),
  async leave() {
    if (!stay) return null;
    await stay.leave();
    stay = undefined;
    return null;
  },
  async loopback(needs) {
    const { watching, sending } = await ready();
    return loopback(who, needs, watching, sending);
  },
  async fault({ kind, ms }) {
    const { watching, sending } = await ready();
    if (kind !== 'hide') emit({ k: 'state', t: Date.now(), who, name: 'fault', detail: { kind, asked: ms } });
    if (kind === 'hide') watching.hide(ms);
    else if (kind === 'silence') watching.silence(ms);
    else if (kind === 'delay') watching.delay(ms);
    else sending.rest(ms);
    return null;
  },
});

const audio = startAudio(who, emit);
let parts: Promise<{ watching: ReturnType<typeof startWatching>; sending: ReturnType<typeof startSending> }> | undefined;
/** The places are laid once, by the first command that needs them. */
const ready = (places = PLACES) =>
  (parts ??= audio.then((started) => ({
    watching: startWatching(who, started, emit, places),
    sending: startSending(who, started, emit),
  })));

const report = (name: string, detail: Record<string, unknown>) => emit({ k: 'state', t: Date.now(), who, name, detail });
window.addEventListener('error', ({ message }) => report('error', { what: 'script', error: message }));
window.addEventListener('unhandledrejection', ({ reason }) => report('error', { what: 'promise', error: String(reason) }));
report('page', { agent: navigator.userAgent, client: version, width: innerWidth, height: innerHeight, secure: isSecureContext });
watchStalls(who, emit);
