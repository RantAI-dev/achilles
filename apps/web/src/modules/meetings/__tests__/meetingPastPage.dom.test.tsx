import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDemoRuntime } from '../../../demo';
import { expectAbsent } from '../../../test/expectAbsent';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  mountMeetingsPage,
  postDemo,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

async function openMeeting(title: string, ended: boolean) {
  const demo = createDemoRuntime();
  const created = await createMeetingViaApi(demo, ALEX_ID, { title, kind: 'instant', participantIds: [JORDAN_ID] });
  if (ended) await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/end`);
  setActiveMeetingId(created.id);
  mountMeetingsPage(demo, ALEX_ID);
  expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
  return demo;
}

function stageBox(): HTMLElement {
  const box = document.querySelector<HTMLElement>('[data-stage-box]');
  if (!box) throw new Error('no stage box');
  return box;
}

describe('the past meeting page', () => {
  it('opens an ended meeting as its recordings, with no join and no Notes or Recordings panel', async () => {
    await openMeeting('Ended Review', true);
    expect(await screen.findByRole('heading', { name: 'This meeting has ended' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(within(stageBox()).getByRole('heading', { name: 'Recordings' })).toBeTruthy();
    expect((await screen.findAllByText(/Ended by host/)).length > 0).toBe(true);
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    expectAbsent(within(stageBox()).queryByRole('button', { name: 'Notes' }));
    expectAbsent(within(stageBox()).queryByRole('button', { name: 'Recordings' }));
    expect(within(stageBox()).getByRole('button', { name: 'Participants' })).toBeTruthy();
  }, 15000);

  it('keeps a meeting that is still open on the lobby', async () => {
    await openMeeting('Open Room', false);
    expect(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'This meeting has ended' }));
  }, 15000);

  it('lands the host on the past page after ending the meeting for everyone', async () => {
    const user = userEvent.setup();
    await openMeeting('Closing Room', false);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'End meeting for all' }));
    expect(await screen.findByRole('heading', { name: 'This meeting has ended' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(within(stageBox()).getByRole('heading', { name: 'Recordings' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Leave meeting' }));
    expectAbsent(within(stageBox()).queryByRole('button', { name: 'Recordings' }));
  }, 30000);
});
