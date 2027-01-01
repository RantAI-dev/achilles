// The whole meeting page for a guest of the organization: the same notice as for everybody, and no device before Stay.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID, ASYNC_FIND_TIMEOUT, createMeetingViaApi, mountMeetingsPage, postDemo, setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment, type DemoRuntime,
} from './meetingPageHarness';

const GUEST = usersFixture.find((user) => user.orgRole === 'guest')!;
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };

beforeEach(() => { setupMeetingPageEnvironment(); reset(); });
afterEach(async () => { await teardownMeetingPageEnvironment(); reset(); });

// The open notice hides the page behind it from `getByRole`, so the page is searched with `hidden`.
const button = (name: string) => screen.queryByRole('button', { name, hidden: true });
const inCall = () => button('Leave meeting') !== null;
const devicesOn = () => ['Turn off microphone', 'Turn off camera'].filter((name) => button(name) !== null).length;
const notice = () => screen.queryByRole('alertdialog');

/** A meeting that its host has joined, with the guest invited. */
async function liveMeeting(demo: DemoRuntime): Promise<string> {
  const { id } = await createMeetingViaApi(demo, ALEX_ID, { title: 'Pilot review', kind: 'scheduled', participantIds: [GUEST.id] });
  expect((await postDemo(demo, ALEX_ID, `/v1/meetings/${id}/join`)).ok).toBe(true);
  return id;
}

async function startRecording(demo: DemoRuntime, id: string): Promise<void> {
  expect((await postDemo(demo, ALEX_ID, `/v1/meetings/${id}/recordings`)).ok).toBe(true);
  demo.fetch.setActingUser(GUEST.id);
}

describe('a guest and the recording notice', () => {
  it('is asked before joining a meeting that is being recorded', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const id = await liveMeeting(demo);
    await startRecording(demo, id);
    setActiveMeetingId(id);
    mountMeetingsPage(demo, GUEST.id);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    const dialog = await screen.findByRole('alertdialog', {}, ASYNC_FIND_TIMEOUT);
    expect(within(dialog).getByText('Your microphone, camera and screen share are off until you choose Stay.')).toBeTruthy();
    expect(within(dialog).getByText('If you stay, you are recorded until you leave or the recording ends.')).toBeTruthy();
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['Leave', 'Stay']);
    expect(inCall()).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect([notice() === null, inCall(), devicesOn()]).toEqual([true, true, 2]), ASYNC_FIND_TIMEOUT);
    expect(button('Withdraw consent') === null).toBe(true);
  }, 20000);

  it('has both devices off from the start of a recording until Stay', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const id = await liveMeeting(demo);
    setActiveMeetingId(id);
    mountMeetingsPage(demo, GUEST.id);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    await waitFor(() => expect([inCall(), devicesOn()]).toEqual([true, 2]), ASYNC_FIND_TIMEOUT);
    await startRecording(demo, id);
    await waitFor(() => expect(notice() === null).toBe(false), ASYNC_FIND_TIMEOUT);
    expect(devicesOn()).toBe(0);
    await user.click(within(notice()!).getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect([notice() === null, devicesOn()]).toEqual([true, 2]), ASYNC_FIND_TIMEOUT);
  }, 20000);
});
