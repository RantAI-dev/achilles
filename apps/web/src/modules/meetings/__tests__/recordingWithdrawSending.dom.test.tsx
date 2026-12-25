// From the press on Withdraw until the server's answer nothing of the person goes out, and no device is turned off for it.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { RecordingConsentControls } from '../RecordingConsentControls';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import type { RecordingConsentControlsState } from '../state/useRecordingConsentSend';
import { alsoBesideCall } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const ALL = 'mic camera share';
const BOTH_BACK = /Your microphone and camera are on again\./;
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const unreachable = () => { throw new Error('offline'); };
const unsupported = () => { throw new ApiError({ status: 409, code: 'recording_withdrawal_not_supported', message: 'refused' }); };

/** Agreed to a recording whose value is true, with every device on. */
async function agreed(): Promise<Page> {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  expect([page.live(), page.sending(), page.notice()]).toEqual([ALL, ALL, 'none']);
  return page;
}

/** Pressed Withdraw; the server has not answered. The returned function lets it answer. */
async function waiting(page: Page, answer?: () => unknown) {
  const release = page.holdWithdrawal(answer);
  const before = FakeRoom.timesOff;
  await page.withdraw();
  return { release, timesOff: () => FakeRoom.timesOff - before };
}

const WAITING = 'Your withdrawal is being stored. Nothing is sent until then.';
const STILL_HEARD = /The others in the meeting can still hear and see you\./;
const isStillHeard = () => screen.queryByText(STILL_HEARD) !== null;
const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw consent' });
const press = async () => { fireEvent.click(button()); await settle(); };

describe('what the page says from the press on Withdraw until the answer', () => {
  it('names the wait from one second on, also to a screen reader, and stops with the answer', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.pass(999);
    expect([page.line(), page.announced()]).toEqual(['', '']);
    await page.pass(1);
    expect([page.line(), page.announced()]).toEqual([WAITING, WAITING]);
    await page.pass(5_000);
    expect([page.line(), page.sending()]).toEqual([WAITING, 'nothing']);
    await wait.release();
    expect([page.line(), page.announced()]).toEqual(['', '']);
    await page.pass(2_000);
    expect(page.line()).toBe('');
    page.stop();
  });

  it('says nothing when the answer comes within a second', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.pass(500);
    await wait.release();
    await page.pass(3_000);
    expect(page.line()).toBe('');
    page.stop();
  });

  it('stops naming the wait when the recording has ended', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.pass(1_000);
    expect(page.line()).toBe(WAITING);
    page.serverSays(null);
    await page.event('rec-1', 'processing', 30, true);
    expect([page.line(), page.sending()]).toEqual(['', ALL]);
    await wait.release();
    page.stop();
  });

  it('names the devices that are off once the first try has failed', async () => {
    const page = await agreed();
    const wait = await waiting(page, unreachable);
    await page.pass(1_000);
    expect(page.line()).toBe(WAITING);
    await wait.release();
    expect(page.line()).toMatch(/^Your microphone, camera and screen share stay off until/);
    page.stop();
  });

  it('no longer says from the press on that the others hear and see the person', async () => {
    const page = await agreed();
    expect(isStillHeard()).toBe(true);
    const wait = await waiting(page);
    expect(isStillHeard()).toBe(false);
    expect(screen.queryByText(/What was recorded before you withdraw stays in the recording\./) !== null).toBe(true);
    await wait.release();
    page.stop();
  });

  it('leaves the focus on the button, which does nothing when it is pressed again', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await wait.release();
    await page.stay();
    const next = page.holdWithdrawal();
    const before = page.sent().length;
    button().focus();
    await press();
    // A button that is disabled for real loses the focus in a browser.
    expect([button().hasAttribute('disabled'), button().getAttribute('aria-disabled'), document.activeElement === button()]).toEqual([false, 'true', true]);
    await press();
    expect([page.sent().length - before, page.sending()]).toEqual([1, 'nothing']);
    await next();
    page.stop();
  });
});

describe('whether the page says that the others still hear and see the person', () => {
  it('it does not after a withdrawal that failed and turned the devices off, and does after a Stay', async () => {
    const page = await agreed();
    const wait = await waiting(page, refused);
    await wait.release();
    expect([page.live(), isStillHeard()]).toEqual(['nothing', false]);
    expect(screen.queryByText(/Your microphone, camera and screen share were turned off\./) !== null).toBe(true);
    await act(async () => { page.state().consentControls.stay(); });
    await settle();
    expect(isStillHeard()).toBe(true);
    page.stop();
  });
});

describe('the button while a withdrawal waits', () => {
  test('hands no press on, and does so again after the answer', () => {
    let presses = 0;
    const controls = (isWithdrawing: boolean) => ({ canWithdraw: true, isWithdrawing, withdraw: () => { presses += 1; } }) as RecordingConsentControlsState;
    const view = render(<RecordingConsentControls controls={controls(true)} />);
    fireEvent.click(button());
    expect(presses).toBe(0);
    view.rerender(<RecordingConsentControls controls={controls(false)} />);
    fireEvent.click(button());
    expect(presses).toBe(1);
  });
});

describe('from the press on Withdraw until the answer', () => {
  it('nothing goes out, no device is turned off, and everything goes on with the answer', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    expect([page.live(), page.sending(), wait.timesOff()]).toEqual([ALL, 'nothing', 0]);
    await page.pass(3_000);
    expect([page.live(), page.sending(), wait.timesOff()]).toEqual([ALL, 'nothing', 0]);
    await wait.release();
    expect([page.live(), page.sending(), wait.timesOff()]).toEqual([ALL, ALL, 0]);
    expect([page.notice(), page.line()]).toEqual(['rec-1', '']);
    page.stop();
  });

  it('a device that was off stays off, and the others go on with the answer', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    const wait = await waiting(page);
    expect([page.live(), page.sending()]).toEqual(['mic share', 'nothing']);
    await wait.release();
    expect([page.live(), page.sending()]).toEqual(['mic share', 'mic share']);
    page.stop();
  });

  for (const device of ['mic', 'camera', 'share'] as const) {
    it(`a ${device} that is turned on does not go out, and is not turned on by the answer`, async () => {
      const page = await agreed();
      await page.turn(device, false);
      const rest = page.live();
      const wait = await waiting(page);
      await page.turn(device, true);
      expect([page.live(), page.sending()]).toEqual([rest, 'nothing']);
      await wait.release();
      expect([page.live(), page.sending()]).toEqual([rest, rest]);
      await page.turn(device, true);
      expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
      page.stop();
    });
  }

  it('a device that is turned off stays off after the answer', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.turn('mic', false);
    expect([page.live(), page.sending()]).toEqual(['camera share', 'nothing']);
    await wait.release();
    expect([page.live(), page.sending()]).toEqual(['camera share', 'camera share']);
    page.stop();
  });

  it('a second press on Withdraw changes nothing', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.withdraw();
    expect([page.live(), page.sending(), page.sent()]).toEqual([ALL, 'nothing', ['stay:1', 'withdraw:2']]);
    await wait.release();
    expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
    page.stop();
  });

  it('a press on a device asks the server nothing, also when its last answer is old', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    await page.pass(11_000);
    const wait = await waiting(page);
    const asked = page.asked();
    await page.turn('camera', true);
    expect([page.live(), page.asked() - asked, page.line()]).toEqual(['mic share', 0, '']);
    await wait.release();
    expect([page.live(), page.sending()]).toEqual(['mic share', 'mic share']);
    page.stop();
  });

  it('everything goes on as before when the recorder cannot apply a withdrawal', async () => {
    const page = await agreed();
    const wait = await waiting(page, unsupported);
    expect([page.live(), page.sending()]).toEqual([ALL, 'nothing']);
    await wait.release();
    expect([page.live(), page.sending(), page.notice(), wait.timesOff()]).toEqual([ALL, ALL, 'none', 0]);
    page.stop();
  });
});

describe('a withdrawal whose first try fails after a wait', () => {
  for (const [name, failure] of [['refused', refused], ['unreachable', unreachable]] as const) {
    it(`turns the devices off, and a device that comes back goes out again (${name})`, async () => {
      const page = await agreed();
      const wait = await waiting(page, failure);
      expect([page.live(), page.sending()]).toEqual([ALL, 'nothing']);
      await wait.release();
      expect([page.live(), page.sending()]).toEqual(['nothing', 'nothing']);
      // The second withdrawal is answered at once, and brings microphone and camera back.
      page.withdrawalAnswer();
      if (name === 'refused') await page.withdraw(); else await page.pass(1_000);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['mic camera', 'mic camera', 'rec-1']);
      await page.turn('share', true);
      expect(page.sending()).toBe(ALL);
      page.stop();
    });
  }
});

describe('a withdrawal whose first try fails when the recording has ended', () => {
  it('turns no device off, and the devices go on sending as they have since the end', async () => {
    const page = await agreed();
    const wait = await waiting(page, unreachable);
    page.serverSays(null);
    await page.event('rec-1', 'processing', 9, true);
    await page.flag(false);
    await page.poll();
    expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
    await wait.release();
    expect([page.live(), page.sending(), wait.timesOff()]).toEqual([ALL, ALL, 0]);
    page.stop();
  });
});

describe('a recording that ends between the press on Withdraw and the answer', () => {
  it('lets the devices send again at once, and the answer changes nothing', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    expect([page.live(), page.sending()]).toEqual([ALL, 'nothing']);
    page.serverSays(null);
    await page.event('rec-1', 'processing', 30, true);
    expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
    await wait.release();
    expect([page.live(), page.sending(), page.notice()]).toEqual([ALL, ALL, 'none']);
    page.stop();
  });

  it('lets a withdrawal from the next recording wait for its own answer', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 31, true);
    expect([page.live(), page.sending(), page.notice()]).toEqual([ALL, ALL, 'rec-2']);
    await page.stay();
    await page.withdraw();
    expect([page.live(), page.sending()]).toEqual([ALL, 'nothing']);
    await wait.release();
    expect([page.live(), page.sending(), page.notice()]).toEqual([ALL, ALL, 'rec-2']);
    page.stop();
  });
});

describe('a withdrawal from the next recording while the one before is still open', () => {
  /** The first withdrawal waits, its recording ends, and the person agrees to the next one. */
  async function nextRecording(page: Page) {
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 31, true);
    await page.stay();
  }

  it('is not ended by the late answer to the one before', async () => {
    const page = await agreed();
    const first = await waiting(page);
    await nextRecording(page);
    const second = await waiting(page);
    await first.release();
    expect([page.live(), page.sending()]).toEqual([ALL, 'nothing']);
    await second.release();
    expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
    page.stop();
  });

  it('keeps every sender empty, also when the senders are slow', async () => {
    const page = await agreed();
    let isReady = () => {};
    FakeRoom.senderReady = new Promise<void>((resolve) => { isReady = resolve; });
    const first = await waiting(page);
    await nextRecording(page);
    const second = await waiting(page);
    isReady();
    await settle();
    expect(page.sending()).toBe('nothing');
    await first.release();
    await page.pass(3_000);
    expect(page.sending()).toBe('nothing');
    await second.release();
    expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
    page.stop();
  });
});

describe('a cut in the connection between the press on Withdraw and the answer', () => {
  // Which of the two answers comes first: the meeting the page asks for after the cut, or the withdrawal.
  for (const first of ['the meeting', 'the withdrawal'] as const) {
    it(`that the session mends lets nothing out, and microphone and camera come back after both answers (${first} first)`, async () => {
      const page = await agreed();
      const wait = await waiting(page);
      const meeting = first === 'the withdrawal' ? page.holdAnswers() : async () => {};
      await page.cut('resume');
      expect(page.sending()).toBe('nothing');
      await page.back({ recording: true });
      await page.pass(1_000);
      expect([page.sending(), page.rows().length]).toEqual(['nothing', 2]);
      if (first === 'the withdrawal') {
        await wait.release();
        expect(page.sending()).toBe('nothing');
        await meeting();
      } else {
        await wait.release();
      }
      await page.pass(1_000);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['mic camera', 'mic camera', 'rec-1']);
      expect(page.line()).toMatch(BOTH_BACK);
      await page.turn('share', true);
      expect(page.sending()).toBe(ALL);
      page.stop();
    });
  }

  it('that the session mends keeps a device off that the person turned off meanwhile', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.cut('resume');
    await page.back({ recording: true });
    await page.pass(1_000);
    await page.turn('camera', false);
    await wait.release();
    await page.pass(1_000);
    expect([page.live(), page.sending()]).toEqual(['mic', 'mic']);
    page.stop();
  });

  it('that needs a new connection publishes nothing on it by itself, and that connection is asked again', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    const old = page.connectionId();
    await page.cut('restart');
    expect([page.live(), page.sending()]).toEqual(['nothing', 'nothing']);
    await page.back({ recording: true, newConnection: true });
    await page.pass(1_000);
    // The new connection has no Stay, so the recorder leaves it out: the notice asks, and the devices follow the rules after a cut.
    expect([FakeRoom.published, page.notice()]).toEqual([['nothing'], 'rec-1']);
    expect(page.rows()).toEqual([`rec-1 ${old} stay`, `rec-1 ${old} withdraw`]);
    expect([page.live(), page.sending()]).toEqual(['mic camera', 'mic camera']);
    await wait.release();
    await page.pass(1_000);
    expect(page.rows()).toEqual([`rec-1 ${old} stay`, `rec-1 ${old} withdraw`]);
    await page.turn('share', true);
    expect([page.live(), page.sending()]).toEqual([ALL, ALL]);
    page.stop();
  });
});

describe('leaving between the press on Withdraw and the answer', () => {
  it('ends the wait with the answer and breaks nothing', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.leaveRoom();
    await wait.release();
    expect(page.state().session).toBeNull();
    page.stop();
  });

  for (const [name, answer] of [['stores it', undefined], ['cannot apply it', unsupported], ['fails', unreachable]] as const) {
    it(`sends nothing more on the way out, also when the server ${name} meanwhile`, async () => {
      const page = await agreed();
      const wait = await waiting(page, answer);
      const given = () => (['microphone', 'camera', 'screen_share'] as const).flatMap((device) => page.history(device)).filter((id) => id !== null).length;
      const before = given();
      const finish = await page.startLeaving();
      await wait.release();
      expect([page.live(), page.sending(), given() - before, page.timesResumed()]).toEqual([ALL, 'nothing', 0, 0]);
      await finish();
      expect([page.sending(), given() - before, page.timesResumed()]).toEqual(['nothing', 0, 0]);
      page.stop();
    });
  }

  it('lets the next visit withdraw while the first withdrawal is still open', async () => {
    const page = await agreed();
    const first = await waiting(page);
    await page.leaveRoom();
    await page.join();
    await page.stay();
    const second = await waiting(page);
    expect(page.sending()).toBe('nothing');
    await second.release();
    await first.release();
    page.stop();
  });
});
