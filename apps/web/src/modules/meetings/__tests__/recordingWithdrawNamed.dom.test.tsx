// What goes out while a withdrawal is not stored and the server names a recording: the same one again, or the next one.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { act, cleanup, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const ALL = 'mic camera share';
const refuse = (code: 'conflict' | 'recording_withdrawal_not_supported') => () => { throw new ApiError({ status: 409, code, message: 'refused' }); };
const answers = [['is open', false], ['was refused', true]] as const;

/** Agreed to rec-1 with every device on. With `isShareNew` the server has not confirmed the share yet. */
async function agreed(isShareNew = false) {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  if (isShareNew) return { page, confirmShare: await page.shareStarts() };
  await page.turn('share', true);
  expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
  return { page, confirmShare: async () => {} };
}

/** Pressed Withdraw. The answer is still out, or it was a refusal. */
async function withdrawn(page: Page, isRefused: boolean) {
  const answer = page.holdWithdrawal(isRefused ? refuse('conflict') : undefined);
  await page.withdraw();
  if (isRefused) await answer();
  return answer;
}

/** Every track that the senders of now were given from here on. */
function givenFromHere(page: Page): () => (string | null)[] {
  const all = () => (['microphone', 'camera', 'screen_share'] as const).map((device) => page.history(device));
  const before = all().map((given) => given.length);
  return () => all().flatMap((given, index) => given.slice(before[index])).filter((id) => id !== null);
}

async function noneThenFirstAgain(page: Page) {
  page.serverSays(null);
  await page.flag(false);
  await page.poll();
  const whileOver = page.shareOnItsWay();
  const given = givenFromHere(page);
  page.serverSays(enforced(REC_1));
  await page.poll();
  return { given, whileOver };
}

async function next(page: Page, isConsentEnforced: boolean) {
  page.serverSays(isConsentEnforced ? enforced(REC_2) : REC_2 && { ...REC_2, isConsentEnforced: false });
  await page.event('rec-2', 'recording', 31, isConsentEnforced);
  await page.poll();
}

const pressStay = async (page: Page) => {
  await act(async () => { page.state().consentControls.stay(); });
  await settle();
};

for (const [name, isRefused] of answers) {
  describe(`a withdrawal that ${name}, when the server names the same recording again`, () => {
    it('leaves every sender empty, until the withdrawal or a new Stay is stored', async () => {
      const { page } = await agreed();
      const answer = await withdrawn(page, isRefused);
      const { given } = await noneThenFirstAgain(page);
      await page.pass(3_000);
      expect([page.live(), page.sending(), given()]).toEqual(['nothing', 'nothing', []]);
      if (isRefused) await pressStay(page); else await answer();
      // The refusal has turned the devices off, and the page saw an end since: the person turns them on.
      if (isRefused) for (const device of ['mic', 'camera'] as const) await page.turn(device, true);
      expect([page.live(), page.sending()]).toEqual(['mic camera', 'mic camera']);
      page.stop();
    });

    it('sends nothing of a share that the server confirms only then', async () => {
      const { page, confirmShare } = await agreed(true);
      expect(page.shareOnItsWay()).toBe('screen_share');
      await withdrawn(page, isRefused);
      expect(page.shareOnItsWay()).toBe(null);
      const { whileOver } = await noneThenFirstAgain(page);
      expect([whileOver, page.shareOnItsWay()]).toEqual([isRefused ? null : 'screen_share', null]);
      await confirmShare();
      await page.pass(3_000);
      expect([page.live(), page.sending()]).toEqual(['nothing', 'nothing']);
      page.stop();
    });
  });

  describe(`a withdrawal that ${name}, when the next recording leaves out whoever has not agreed`, () => {
    it('asks for the next one, and keeps nothing back for the one before', async () => {
      const { page } = await agreed();
      const answer = await withdrawn(page, isRefused);
      const { timesOff } = FakeRoom;
      await next(page, true);
      const devices = isRefused ? 'nothing' : ALL;
      expect([page.live(), page.sending(), page.notice(), FakeRoom.timesOff - timesOff]).toEqual([devices, devices, 'rec-2', 0]);
      await page.stay();
      if (!isRefused) await answer();
      expect([page.live(), page.sending(), page.notice()]).toEqual([devices, devices, 'none']);
      await page.turn('mic', true);
      expect(page.sending()).toBe(isRefused ? 'mic' : ALL);
      page.stop();
    });

    it(`${isRefused ? 'sends nothing of' : 'goes on with'} a share that the server confirms only then`, async () => {
      const { page, confirmShare } = await agreed(true);
      await withdrawn(page, isRefused);
      await next(page, true);
      expect(page.shareOnItsWay()).toBe(isRefused ? null : 'screen_share');
      await confirmShare();
      const devices = isRefused ? 'nothing' : ALL;
      expect([page.live(), page.sending(), page.notice()]).toEqual([devices, devices, 'rec-2']);
      page.stop();
    });
  });

  describe(`a withdrawal that ${name}, when the next recording does not leave anyone out`, () => {
    it('turns the devices off with every sender empty, until a Stay', async () => {
      const { page } = await agreed();
      const given = givenFromHere(page);
      const answer = await withdrawn(page, isRefused);
      await next(page, false);
      expect([page.live(), page.sending(), page.notice(), given()]).toEqual(['nothing', 'nothing', 'rec-2', []]);
      await page.pass(3_000);
      if (!isRefused) await answer();
      expect([page.live(), page.sending(), page.notice()]).toEqual(['nothing', 'nothing', 'rec-2']);
      await page.stay();
      expect([page.live(), page.sending(), page.notice()]).toEqual(['mic camera', 'mic camera', 'none']);
      page.stop();
    });

    it('sends nothing of a share that the server confirms only then', async () => {
      const { page, confirmShare } = await agreed(true);
      await withdrawn(page, isRefused);
      await next(page, false);
      expect(page.shareOnItsWay()).toBe(null);
      await confirmShare();
      expect([page.live(), page.sending(), page.notice()]).toEqual(['nothing', 'nothing', 'rec-2']);
      page.stop();
    });

    it('leaves the devices off on the next connection too', async () => {
      const { page } = await agreed();
      await withdrawn(page, isRefused);
      await page.cut('restart');
      page.serverSays(REC_2 && { ...REC_2, isConsentEnforced: false });
      await page.back({ recording: true, newConnection: true });
      await page.pass(3_000);
      expect([FakeRoom.published, page.live(), page.sending(), page.notice()]).toEqual([['nothing'], 'nothing', 'nothing', 'rec-2']);
      page.stop();
    });
  });
}

describe('a share that the server has not confirmed when a notice opens, with no other device on', () => {
  const RUNS = REC_1 && { ...REC_1, isConsentEnforced: false };

  /** The snapshot names no device that is on, so nothing but the notice itself takes the share back. */
  async function onlySharing() {
    // The server asks for no hold after a cut, so a share can begin before the answer.
    const page = await openPage(null, false, false);
    await page.join();
    for (const device of ['mic', 'camera'] as const) await page.turn(device, false);
    return page;
  }

  /** Each device that goes off brings a new snapshot, and a snapshot must not turn them all off again. */
  async function staysBack(page: Page, confirmShare: () => Promise<void>, askedBefore: number) {
    expect([page.live(), page.shareOnItsWay(), page.notice()]).toEqual(['nothing', null, 'rec-1']);
    await confirmShare();
    await page.pass(3_000);
    expect([page.live(), page.sending(), page.notice(), FakeRoom.micAskedOff - askedBefore]).toEqual(['nothing', 'nothing', 'rec-1', 1]);
    page.stop();
  }

  it('does not go out when a recording starts', async () => {
    const page = await onlySharing();
    const confirmShare = await page.shareStarts();
    expect(page.shareOnItsWay()).toBe('screen_share');
    const asked = FakeRoom.micAskedOff;
    page.serverSays(RUNS);
    await page.event('rec-1', 'recording', 5, false);
    await staysBack(page, confirmShare, asked);
  });

  it('does not go out when the answer after a short cut names a recording', async () => {
    const page = await onlySharing();
    await page.cut('resume');
    page.serverSays(RUNS);
    const answer = page.holdAnswers();
    await page.back({ recording: false });
    const confirmShare = await page.shareStarts();
    expect([page.shareOnItsWay(), page.notice()]).toEqual(['screen_share', 'none']);
    const asked = FakeRoom.micAskedOff;
    await answer();
    await staysBack(page, confirmShare, asked);
  });
});

describe('what a screen reader says after a refusal', () => {
  const announcers = () => [...document.querySelectorAll('[aria-live="polite"], [role="alert"]')].map((node) => node.textContent).filter(Boolean);
  const lines = () => announcers().join(' ');
  for (const [name, code] of [['turned down', 'conflict'], ['not supported', 'recording_withdrawal_not_supported']] as const) {
    for (const isStopping of [false, true]) {
      it(`is one text, and it stays (${name}${isStopping ? ', while the recording stops' : ''})`, async () => {
        const { page } = await agreed();
        const answer = page.holdWithdrawal(refuse(code));
        await page.withdraw();
        await page.pass(1_000);
        if (isStopping) {
          page.serverSays(REC_1 && { ...REC_1, status: 'stopping', isConsentEnforced: true, isOptIn: true });
          await page.event('rec-1', 'stopping', 5, true);
        }
        let letGo = () => {};
        // The camera is slow to go off, so that a text from before it is off would be heard.
        FakeRoom.cameraOff = new Promise((resolve) => { letGo = resolve; });
        const said: string[] = [];
        const watch = new MutationObserver(() => { if (said.at(-1) !== lines()) said.push(lines()); });
        watch.observe(document.body, { subtree: true, childList: true, characterData: true });
        await answer();
        expect([page.live(), page.sending()]).toEqual(['camera', 'nothing']);
        const whileSwitching = lines();
        expect([announcers().length, /turned off/.test(whileSwitching)]).toEqual([1, false]);
        letGo();
        await settle();
        await page.pass(3_000);
        watch.disconnect();
        expect([said, whileSwitching]).toEqual([[lines()], lines()]);
        expect(lines()).toContain('Could not withdraw your consent.');
        page.stop();
      });
    }
  }
});

describe('the way out after a refusal', () => {
  it('works from the moment the page offers it, while a camera is still going off', async () => {
    const { page } = await agreed();
    const button = () => screen.queryByRole('button', { name: 'Withdraw consent' });
    let letGo = () => {};
    FakeRoom.cameraOff = new Promise((resolve) => { letGo = resolve; });
    await withdrawn(page, true);
    expect([page.live(), button()?.getAttribute('aria-disabled')]).toEqual(['camera', null]);
    const sent = page.sent().length;
    const answer = page.holdWithdrawal(refuse('conflict'));
    await act(async () => { button()!.click(); });
    await settle();
    // The end of the first withdrawal says nothing about the second.
    letGo();
    await settle();
    expect([page.sent().length - sent, button()?.getAttribute('aria-disabled'), page.sending()]).toEqual([1, 'true', 'nothing']);
    await page.withdraw();
    expect(page.sent().length - sent).toBe(1);
    await answer();
    page.withdrawalAnswer();
    await page.withdraw();
    expect([page.sent().length - sent, page.notice()]).toEqual([2, 'rec-1']);
    page.stop();
  });
});

describe('two devices that could not send again', () => {
  it('the one that is still off stays named after the other is turned on', async () => {
    const { page } = await agreed();
    const answer = await withdrawn(page, false);
    page.refuseTracks('microphone');
    page.refuseTracks('camera');
    await answer();
    expect(page.line()).toStartWith('Your microphone and camera could not send again');
    await page.turn('mic', true);
    expect([page.live(), page.line()]).toEqual(['mic share', 'Your camera could not send again and was turned off. Turn it on to try again.']);
    page.stop();
  });
});
