// A browser that is slow to change what a sender carries, refuses it or never answers, while a notice turns the devices off and on.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { installFakeMediaClasses, joinedRoom, opening, type standInForServer } from './publishingClient';

let client!: ReturnType<typeof standInForServer>;
const realClient = { ...(await import('livekit-client')) };
mock.module('livekit-client', () => ({ ...realClient, Room: joinedRoom(realClient, (_room, made) => { client = made; }) }));
const { createLiveKitAdapter } = await import('../livekitSession');
const { disableLocalSessionTracks, restoreSessionTracks } = await import('../../../modules/meetings/state/consentSessionTracks');

const { setImmediate: realImmediate } = globalThis;
/** Lets everything run that waits for no timer. */
const turn = () => new Promise<void>((resolve) => { realImmediate(() => resolve()); });

let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => {
  removeFakes();
  mock.module('livekit-client', () => realClient);
});
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); opening.until = null; });

const NAMES = { microphone: 'micOn', camera: 'cameraOn' } as const;
type Source = keyof typeof NAMES;

/** When the browser answers, counted from the call that it holds, and whether it refuses the next track then. */
const ANSWERS = {
  'in time': { after: 1_500, refuses: false },
  'late, and takes the track': { after: 3_500, refuses: false },
  'late, and refuses the track': { after: 3_500, refuses: true },
  'never': { after: Infinity, refuses: false },
} as const;

async function room(source: Source) {
  let isNoticeOpen = false;
  let now = 0;
  const due: { at: number; run(): void }[] = [];
  const joining = createLiveKitAdapter().connect({
    serverUrl: 'wss://media.test', token: 'token', identity: 'alex-morgan', userId: 'user-1', meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
    micOn: true, cameraOn: true, suppressAutoPublishIfRecording: true, isRecordingConsented: () => !isNoticeOpen,
  });
  let hasJoined = false;
  void joining.then(() => { hasJoined = true; });
  while (!hasJoined) { await turn(); jest.advanceTimersByTime(10); }
  const session = await joining;
  client.serverLists('camera', 'microphone');
  const isLive = (medium: unknown): boolean => {
    const track = medium as MediaStreamTrack | null;
    return Boolean(track?.enabled) && track?.readyState === 'live';
  };
  const checked: string[] = [];
  const check = (): void => {
    if (isNoticeOpen && client.everySender.some(({ track }) => isLive(track))) checked.push(`something goes out under the notice at ${now}`);
  };
  return {
    session, checked,
    sender: client.sender(source),
    at(ms: number, run: () => void) { if (ms !== Infinity) due.push({ at: now + ms, run }); },
    openNotice() {
      isNoticeOpen = true;
      void disableLocalSessionTracks(session, { every: true });
      check();
    },
    stay() {
      isNoticeOpen = false;
      void restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => !isNoticeOpen);
    },
    async pass(ms: number) {
      for (const end = now + ms; now < end; now += 100) {
        for (const { run } of due.filter(({ at }) => at === now)) run();
        for (let i = 0; i < 40; i += 1) { await Promise.resolve(); check(); }
        await turn();
        check();
        jest.advanceTimersByTime(100);
      }
    },
    /** What the page says of each device, and whether it goes out. */
    state() {
      const local = session.getSnapshot().participants.find((each) => each.isLocal)!;
      return (Object.keys(NAMES) as Source[]).map((each) => {
        const used = client.captured.findLast((track) => track.source === each) as unknown as { sender?: { track: unknown } };
        return { page: local[NAMES[each]], out: isLive(used.sender?.track) };
      });
    },
    /** How many senders carry something live, whoever uses them. */
    live: () => client.everySender.filter(({ track }) => isLive(track)).length,
  };
}

describe('a sender that the browser is slow to change', () => {
  for (const source of ['microphone', 'camera'] as const)
    // A camera is captured anew after Stay, and its sender gets the last capture first.
    for (const change of source === 'camera' ? (['empty', 'fill', 'fill with the new capture of'] as const) : (['empty', 'fill'] as const))
      for (const [name, { after, refuses }] of Object.entries(ANSWERS))
        for (const isAskedAgain of [false, true])
          for (const canCapture of [true, false])
            it(`${change} the ${source}, ${name}${isAskedAgain ? ', with one more notice meanwhile' : ''}${canCapture ? '' : ', and no new capture'}`, async () => {
              const { session, checked, sender, at, openNotice, stay, pass, state, live } = await room(source);
              const answer = Promise.withResolvers<void>();
              const hold = () => {
                sender.until = answer.promise;
                at(after, () => { if (refuses) sender.refusals = 1; sender.until = null; answer.resolve(); });
              };
              if (change === 'empty') hold();
              openNotice();
              await pass(500);
              if (change === 'fill') hold();
              const opened = Promise.withResolvers<void>();
              if (change === 'fill with the new capture of') {
                opening.until = opened.promise;
                at(200, () => { hold(); opening.until = null; opened.resolve(); });
              }
              stay();
              if (isAskedAgain) {
                await pass(500);
                openNotice();
                await pass(2_500);
                stay();
              }
              if (!canCapture) {
                // The camera that Stay opens is there, and the next one is not.
                await pass(400);
                client.participant.createTracks = () => Promise.reject(new Error('NotReadableError'));
              }
              await pass(15_000);
              expect(checked).toEqual([]);
              const now = state();
              expect(now.map(({ page }) => page)).toEqual(now.map(({ out }) => out));
              expect(live()).toBe(now.filter(({ out }) => out).length);
              if (canCapture) expect(now.map(({ page }) => page)).toEqual([true, true]);
              void session.leave();
              await pass(3_000);
            });
});
