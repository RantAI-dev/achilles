// The lobby's camera and switches: no camera behind the phone list, and one device choice shared with
// the join, the waiting room and a return to the lobby.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDemoRuntime, type DemoRuntime } from '../../../demo';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { PHONE_QUERY } from '../../../lib/phone';
import { setActiveMeetingId } from '../state/meetingsNav';
import { isListedMeeting } from '../state/listedMeetings';
import { ALEX_ID, ASYNC_FIND_TIMEOUT, JORDAN_ID, createMeetingViaApi, mountMeetingsPage, postDemo, setupMeetingPageEnvironment, stubMatchMedia, teardownMeetingPageEnvironment } from './meetingPageHarness';

/** A camera that counts the tracks it hands out and the tracks stopped again. */
const camera = { started: 0, stopped: 0 };
let restore: (() => void)[] = [];

beforeEach(() => {
  setupMeetingPageEnvironment();
  Object.assign(camera, { started: 0, stopped: 0 });
  const before = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  const getUserMedia = async () => {
    camera.started += 1;
    const track = { stop: () => { camera.stopped += 1; } } as unknown as MediaStreamTrack;
    // A real MediaStream, so the preview video accepts it.
    return Object.assign(new MediaStream(), { getTracks: () => [track] });
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  restore.push(() => (before ? Object.defineProperty(navigator, 'mediaDevices', before) : delete (navigator as { mediaDevices?: unknown }).mediaDevices));
});

afterEach(async () => {
  for (const undo of restore) undo();
  restore = [];
  await teardownMeetingPageEnvironment();
});

const live = () => camera.started - camera.stopped;
const user = userEvent.setup();
const press = (name: string) => user.click(screen.getByRole('button', { name }));
const lobby = () => screen.findByRole('heading', { name: 'Ready to join?' }, ASYNC_FIND_TIMEOUT);
const showsBothOff = (root: HTMLElement = document.body) => {
  expect(within(root).getByRole('button', { name: 'Turn on microphone' })).toBeTruthy();
  expect(within(root).getByRole('button', { name: 'Turn on camera' })).toBeTruthy();
};

/** A meeting Alex hosts with Jordan invited, opened as `viewer`. */
async function open(title: string, viewer: string, more: { isLobbyEnabled?: boolean; active?: boolean; before?: (demo: DemoRuntime, id: string) => Promise<void> } = {}) {
  const demo = createDemoRuntime();
  const { id } = await createMeetingViaApi(demo, ALEX_ID, { title, kind: 'instant', participantIds: [JORDAN_ID], isLobbyEnabled: more.isLobbyEnabled ?? false });
  await more.before?.(demo, id);
  if (more.active !== false) setActiveMeetingId(id);
  mountMeetingsPage(demo, viewer);
  return { demo, id };
}

async function switchBothOffAndJoin() {
  await lobby();
  await press('Turn off microphone');
  await press('Turn off camera');
  await press('Join meeting');
}

describe('the lobby camera on a phone', () => {
  it('opens only while the lobby is on screen, and stops when Back shows the list', async () => {
    restore.push(stubMatchMedia({ [PHONE_QUERY]: true }));
    const { id } = await open('Phone Lobby', ALEX_ID, { active: false });
    await screen.findAllByText('Phone Lobby', undefined, ASYNC_FIND_TIMEOUT);
    await new Promise((r) => setTimeout(r, 50));
    expect(camera.started).toBe(0);

    act(() => setActiveMeetingId(id));
    await lobby();
    await waitFor(() => expect(live()).toBe(1));
    act(() => setActiveMeetingId(null));
    await waitFor(() => expect(camera.stopped).toBe(1));
    expect(live()).toBe(0);
  }, 15000);
});

describe('the lobby switches are the call choice', () => {
  it('keeps both off after Join and Leave, with no camera', async () => {
    await open('Leave Again', ALEX_ID);
    await switchBothOffAndJoin();
    await user.click(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT));
    await lobby();
    showsBothOff();
    expect(camera.started).toBe(1);
    expect(live()).toBe(0);
  }, 20000);

  it('keeps both off in the waiting room', async () => {
    // The host is in, so the invitee waits to be let in.
    await open('Wait Here', JORDAN_ID, { isLobbyEnabled: true, before: async (demo, id) => void (await postDemo(demo, ALEX_ID, `/v1/meetings/${id}/join`)) });
    await switchBothOffAndJoin();
    await screen.findByRole('heading', { name: 'Waiting for the host to let you in' }, ASYNC_FIND_TIMEOUT);
    showsBothOff();
    expect(live()).toBe(0);
  }, 20000);

  it('keeps both off on the lobby after being removed, with no camera', async () => {
    const { demo, id } = await open('Removed', JORDAN_ID);
    await switchBothOffAndJoin();
    await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    await postDemo(demo, ALEX_ID, `/v1/meetings/${id}/participants/${JORDAN_ID}/kick`);
    await user.click(await screen.findByRole('button', { name: 'Back to room details' }, ASYNC_FIND_TIMEOUT));
    await lobby();
    showsBothOff();
    expect(live()).toBe(0);
  }, 20000);

  it('counts a switch pressed while Joining... shows for the call that opens', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // Every join request waits until the switches are pressed.
    const holdJoins = async (demo: DemoRuntime) => {
      const real = demo.fetch;
      demo.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith('/join') && (await held), real(input, init)), real);
    };
    await open('Press While Joining', ALEX_ID, { before: holdJoins });
    await lobby();
    await press('Join meeting');
    // The aria-label keeps the name while the text reads Joining...
    await waitFor(() => expect(screen.getByRole('button', { name: 'Join meeting' }).textContent).toBe('Joining...'));
    await press('Turn off microphone');
    await press('Turn off camera');
    await act(async () => release());

    const leave = await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    showsBothOff(leave.closest<HTMLElement>('[data-controls]')!);
  }, 20000);
});

describe('the lobby camera after a call', () => {
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 50))));
  const joinAndLeave = async () => {
    await lobby();
    await press('Join meeting');
    const leave = await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    // The call has opened its own camera by now, so a later count is the lobby's.
    const inCall = camera.started;
    await user.click(leave);
    await lobby();
    await settle();
    return inCall;
  };

  it('stays off after Leave until the camera switch is pressed, and the switch keeps its choice', async () => {
    await open('Stay Off', ALEX_ID);
    const inCall = await joinAndLeave();
    expect(camera.started).toBe(inCall);
    expect(live()).toBe(0);
    expect(screen.getByText('Your camera starts when you join')).toBeTruthy();

    await press('Turn off camera');
    expect(camera.started).toBe(inCall);
    await press('Turn on camera');
    await waitFor(() => expect(live()).toBe(1));
  }, 20000);

  it('starts again when another meeting is opened', async () => {
    const { demo } = await open('First Room', ALEX_ID);
    const other = await createMeetingViaApi(demo, ALEX_ID, { title: 'Second Room', kind: 'instant', participantIds: [JORDAN_ID], isLobbyEnabled: false });
    await joinAndLeave();
    expect(live()).toBe(0);
    act(() => setActiveMeetingId(other.id));
    await waitFor(() => expect(live()).toBe(1), ASYNC_FIND_TIMEOUT);
  }, 20000);

  it('starts for another meeting opened from the phone list during a call', async () => {
    restore.push(stubMatchMedia({ [PHONE_QUERY]: true }));
    let next = '';
    const makeNext = async (demo: DemoRuntime) => {
      ({ id: next } = await createMeetingViaApi(demo, ALEX_ID, { title: 'Next Room', kind: 'instant', participantIds: [JORDAN_ID], isLobbyEnabled: false }));
    };
    const { demo } = await open('Older Room', ALEX_ID, { active: false, before: makeNext });
    // With none opened the page keeps the first of the list, so this call goes on behind the list.
    const list = (await (await demo.fetch('/v1/meetings')).json()) as { data: MeetingResponse[] };
    const first = list.data.filter(isListedMeeting)[0].id;
    const target = first === next ? list.data.filter(isListedMeeting)[1].id : next;
    act(() => setActiveMeetingId(first));
    await lobby();
    await press('Join meeting');
    await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    act(() => setActiveMeetingId(null));
    await settle();
    act(() => setActiveMeetingId(target));
    await lobby();
    await waitFor(() => expect(live()).toBe(1), ASYNC_FIND_TIMEOUT);
    expect(screen.queryByText('Your camera starts when you join') === null).toBe(true);
  }, 20000);

  it('stays off after being removed', async () => {
    const { demo, id } = await open('Removed On', JORDAN_ID);
    await lobby();
    await press('Join meeting');
    await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    await postDemo(demo, ALEX_ID, `/v1/meetings/${id}/participants/${JORDAN_ID}/kick`);
    await user.click(await screen.findByRole('button', { name: 'Back to room details' }, ASYNC_FIND_TIMEOUT));
    await lobby();
    await settle();
    expect(live()).toBe(0);
  }, 20000);
});
