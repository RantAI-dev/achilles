// The call opens with what the microphone and camera switches show when the devices go on, however long ago Join was
// pressed. The bar, the notice about a recording and the simulated call are the real ones; the camera is a stand-in.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { useState } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import type { MediaConnectOptions, MediaSession } from '../../../api/media/mediaSession';
import { RuntimeProvider, useRuntimeActions, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createSimulatedAdapter } from '../../../demo/media/simulatedSession';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingControlBar } from '../MeetingControlBar';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { createDeviceChoice } from '../state/deviceChoice';
import { recordRecordingChange, resetRecordingConsent } from '../state/recordingState';
import { useMeetingSession } from '../state/useMeetingSession';
import { ALEX_ID, dataSourceForUser } from './meetingPageHarness';
import { makeActiveRec, makeMeeting, MEETING_ID, USER_ID } from './recordingConsentHarness';

type Admission = MeetingDetail['participants'][0]['admissionState'];
type Detail = ReturnType<typeof makeMeeting>;

/** How often the browser was asked for the camera, and the cameras that run now. */
let cameraAsked = 0;
let cameras = 0;
/** What the browser waits for before it gives the camera, and the server before it answers a join. */
let cameraAnswer: Promise<void> | undefined;
let joinAnswer: Promise<void> | undefined;
let isRecording = false;
let answerJoin: () => object;
let show: (meeting: Detail) => void;
let kick: () => void;
let calls: MediaSession[];
/** What the page gave the media session for the last join. */
let asked: MediaConnectOptions;
/** Every device that the page turned on in the open call. */
let turnedOn: string[];
/** Runs once: when the media session is there and the page has not taken it, or has taken it and does not show it yet. */
let beforeOpen: (() => void) | undefined;
let beforeShown: (() => void) | undefined;
let changePerson: () => void;

const ownDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const joined = { serverUrl: 'demo://stage', token: 'token', identity: 'me', activeRecording: null };
const refuse = () => { throw new ApiError({ status: 409, code: 'meeting_not_admitted', message: 'Wait' }); };

beforeEach(() => {
  resetRecordingConsent();
  cameraAsked = 0;
  cameras = 0;
  cameraAnswer = undefined;
  joinAnswer = undefined;
  isRecording = false;
  answerJoin = () => joined;
  calls = [];
  turnedOn = [];
  beforeOpen = undefined;
  beforeShown = undefined;
  const getUserMedia = async () => {
    cameraAsked += 1;
    await cameraAnswer;
    cameras += 1;
    return { getTracks: () => [{ stop: () => { cameras -= 1; } }] };
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
});
afterEach(() => {
  cleanup();
  resetRecordingConsent();
  if (ownDevices) Object.defineProperty(navigator, 'mediaDevices', ownDevices);
  else delete (navigator as unknown as Record<string, unknown>).mediaDevices;
});

function Page({ first }: { first: Detail }) {
  const [meeting, setMeeting] = useState(first);
  show = setMeeting;
  const { setActingUser } = useRuntimeActions();
  changePerson = () => setActingUser(ALEX_ID);
  const state = useMeetingSession(meeting, USER_ID);
  return (
    <>
      <span data-testid="phase">{state.phase}</span>
      <span data-testid="error">{state.errorMessage ?? ''}</span>
      <MeetingControlBar meeting={meeting} sessionState={state} />
      <RecordingConsentDialog prompt={state.consentPrompt} onStay={state.acceptConsent} onLeave={state.declineConsent} />
    </>
  );
}

function open(first: Detail) {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
        await joinAnswer;
        return answerJoin() as T;
      }
      throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
    },
  };
  const simulated = createSimulatedAdapter({
    invitees: () => [], markConnected: () => {}, isRecording: () => isRecording,
    onHostAction: (_id, listener) => {
      kick = () => listener({ kind: 'kick', userId: USER_ID });
      return () => {};
    },
  });
  const adapter = {
    connect: async (options: Parameters<typeof simulated.connect>[0]) => {
      asked = options;
      const call = await simulated.connect(options);
      calls.push(call);
      beforeOpen?.();
      return {
        ...call,
        setMicrophone: (on: boolean) => { if (on) turnedOn.push('microphone'); return call.setMicrophone(on); },
        setCamera: (on: boolean) => { if (on) turnedOn.push('camera'); return call.setCamera(on); },
        // The page follows the session in the step in which it takes it, and shows it after that step.
        subscribe: (listener: () => void) => {
          queueMicrotask(() => {
            beforeShown?.();
            beforeShown = undefined;
          });
          return call.subscribe(listener);
        },
      };
    },
  };
  const runtime: RuntimeHandle = {
    ws: createFakeBrowserWs().ws,
    router: { auth: transport, forFeature: () => transport, external: () => async () => new Response() },
    setActingUser: () => {},
    resetDemo: () => {},
    mediaAdapter: () => adapter,
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <TooltipProvider>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <Page first={first} />
          </AchillesProvider>
        </TooltipProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

function hold() {
  let release = (): void => undefined;
  const until = new Promise<void>((resolve) => { release = resolve; });
  return { until, release: () => act(async () => { release(); await tick(); }) };
}

const user = userEvent.setup();
const press = (name: string) => user.click(screen.getByRole('button', { name }));
/** Presses a button of the page as it was before the call. */
const pressWhileJoining = (name: string) => () => {
  expect(screen.getByTestId('phase').textContent).toBe('joining');
  screen.getByRole('button', { name }).click();
};
const phaseIs = (phase: string) => waitFor(() => expect(screen.getByTestId('phase').textContent).toBe(phase));
const showsSwitches = (micOn: boolean, cameraOn: boolean) => {
  expect(screen.getByRole('button', { name: micOn ? 'Turn off microphone' : 'Turn on microphone' })).toBeTruthy();
  expect(screen.getByRole('button', { name: cameraOn ? 'Turn off camera' : 'Turn on camera' })).toBeTruthy();
};
const as = (admissionState: Admission, more: Partial<Detail> = {}): Detail => {
  const meeting = makeMeeting({ isLobbyEnabled: true, ...more });
  return { ...meeting, participants: meeting.participants.map((p) => (p.userId === USER_ID ? { ...p, admissionState } : p)) };
};
const setAdmission = (admissionState: Admission, more?: Partial<Detail>) =>
  act(async () => { show(as(admissionState, more)); await tick(); });

async function waitInLobby() {
  answerJoin = refuse;
  await press('Join meeting');
  await phaseIs('waiting');
  answerJoin = () => joined;
}

/** The buttons of the open call, the camera that runs, and no complaint about a device. */
async function expectCall(micOn: boolean, cameraOn: boolean) {
  await phaseIs('connected');
  showsSwitches(micOn, cameraOn);
  expect(cameras).toBe(cameraOn ? 1 : 0);
  expect(screen.getByTestId('error').textContent).toBe('');
}

const RECORDED = { activeRecording: makeActiveRec('rec-1') };

describe('a switch pressed while waiting for the host', () => {
  it('keeps both off after being let in, and never asks for the camera', async () => {
    open(as('pending'));
    await waitInLobby();
    await press('Turn off microphone');
    await press('Turn off camera');
    await setAdmission('admitted');
    await expectCall(false, false);
    expect(cameraAsked).toBe(0);
  });

  it('keeps the microphone alone off', async () => {
    open(as('pending'));
    await waitInLobby();
    await press('Turn off microphone');
    await setAdmission('admitted');
    await expectCall(false, true);
  });

  it('keeps the camera alone off', async () => {
    open(as('pending'));
    await waitInLobby();
    await press('Turn off camera');
    await setAdmission('admitted');
    await expectCall(true, false);
    expect(cameraAsked).toBe(0);
  });

  it('opens with both that were switched on again', async () => {
    open(as('pending'));
    await press('Turn off microphone');
    await press('Turn off camera');
    await waitInLobby();
    await press('Turn on microphone');
    await press('Turn on camera');
    await setAdmission('admitted');
    await expectCall(true, true);
  });
});

describe('a switch pressed while joining', () => {
  it('keeps both off when pressed before the server has answered', async () => {
    const answer = hold();
    joinAnswer = answer.until;
    open(makeMeeting());
    await press('Join meeting');
    expect(screen.getByText('Joining...')).toBeTruthy();
    await press('Turn off microphone');
    await press('Turn off camera');
    await answer.release();
    await expectCall(false, false);
    expect(cameraAsked).toBe(0);
  });

  it('keeps both off when pressed while the browser asks for the camera, and says nothing of a failure', async () => {
    const answer = hold();
    cameraAnswer = answer.until;
    open(makeMeeting());
    await press('Join meeting');
    await waitFor(() => expect(cameraAsked).toBe(1));
    await press('Turn off microphone');
    await press('Turn off camera');
    await answer.release();
    await expectCall(false, false);
  });

  it('opens with both that were switched on', async () => {
    const answer = hold();
    joinAnswer = answer.until;
    open(makeMeeting());
    await press('Turn off microphone');
    await press('Turn off camera');
    await press('Join meeting');
    await press('Turn on microphone');
    await press('Turn on camera');
    await answer.release();
    await expectCall(true, true);
  });

  it('turns a device off that is switched off before the page takes the call', async () => {
    open(makeMeeting());
    beforeOpen = pressWhileJoining('Turn off microphone');
    await press('Join meeting');
    await expectCall(false, true);
  });

  it('turns a device off that is switched off before the page shows the call', async () => {
    open(makeMeeting());
    beforeShown = pressWhileJoining('Turn off microphone');
    await press('Join meeting');
    await expectCall(false, true);
  });

  it('turns a device on that is switched on before the page shows the call', async () => {
    open(makeMeeting());
    await press('Turn off camera');
    beforeShown = pressWhileJoining('Turn on camera');
    await press('Join meeting');
    await expectCall(true, true);
  });
});

describe('a switch pressed around the notice about a recording', () => {
  const cannotReachSwitches = async () => {
    expect(await screen.findByRole('button', { name: 'Stay' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: /Turn (on|off) (microphone|camera)/ }));
    expect(cameraAsked).toBe(0);
  };

  it('before joining: keeps off what is switched off after Stay', async () => {
    open(makeMeeting(RECORDED));
    await press('Join meeting');
    await cannotReachSwitches();
    const answer = hold();
    joinAnswer = answer.until;
    await press('Stay');
    await phaseIs('joining');
    await press('Turn off microphone');
    await press('Turn off camera');
    await answer.release();
    await expectCall(false, false);
    expect(cameraAsked).toBe(0);
  });

  it('after being let in: keeps off what was switched off while waiting', async () => {
    open(as('pending'));
    await waitInLobby();
    await press('Turn off microphone');
    await press('Turn off camera');
    await setAdmission('admitted', RECORDED);
    await cannotReachSwitches();
    await press('Stay');
    await expectCall(false, false);
    expect(cameraAsked).toBe(0);
  });

  it('after the join: keeps off what was switched off before the server named the recording', async () => {
    const answer = hold();
    joinAnswer = answer.until;
    answerJoin = () => ({ ...joined, ...RECORDED });
    open(makeMeeting());
    await press('Join meeting');
    await press('Turn off microphone');
    await press('Turn off camera');
    await answer.release();
    await cannotReachSwitches();
    await press('Stay');
    await expectCall(false, false);
    expect(cameraAsked).toBe(0);
  });

  /** A recording starts while the browser asks for the camera, so the notice opens in the call with every device off. */
  async function joinIntoRecording(presses: string[]) {
    const answer = hold();
    cameraAnswer = answer.until;
    open(makeMeeting());
    await press('Join meeting');
    await waitFor(() => expect(cameraAsked).toBe(1));
    for (const name of presses) await press(name);
    isRecording = true;
    return answer;
  }
  const allOff = () => {
    const local = calls[0].getSnapshot().participants.find((p) => p.isLocal)!;
    expect([local.micOn, local.cameraOn, cameras]).toEqual([false, false, 0]);
  };

  it('in the call: Stay brings back only what the switches showed last', async () => {
    const answer = await joinIntoRecording(['Turn off microphone']);
    await answer.release();
    expect(await screen.findByText('Choosing Stay will turn on your camera according to your settings.')).toBeTruthy();
    allOff();
    await press('Stay');
    await waitFor(() => showsSwitches(false, true));
    expect(cameras).toBe(1);
  });

  const STAY_TURNS_ON = {
    both: 'Choosing Stay will turn on your microphone and camera according to your settings.',
    microphone: 'Choosing Stay will turn on your microphone according to your settings.',
  };
  for (const [moment, at] of [
    ['before the page takes the call', (run: () => void) => { beforeOpen = run; }],
    ['before the page shows the notice', (run: () => void) => { beforeShown = run; }],
  ] as const) {
    it(`in the call: a camera switched off ${moment} is not named and stays off after Stay`, async () => {
      const answer = await joinIntoRecording([]);
      at(pressWhileJoining('Turn off camera'));
      await answer.release();
      expect(await screen.findByText(STAY_TURNS_ON.microphone)).toBeTruthy();
      allOff();
      await press('Stay');
      await waitFor(() => showsSwitches(true, false));
      expect(cameras).toBe(0);
    });

    it(`in the call: a camera switched on ${moment} is named, and goes on only after Stay`, async () => {
      isRecording = true;
      open(makeMeeting());
      await press('Turn off camera');
      at(pressWhileJoining('Turn on camera'));
      await press('Join meeting');
      expect(await screen.findByText(STAY_TURNS_ON.both)).toBeTruthy();
      allOff();
      expect(turnedOn).toEqual([]);
      expect(cameraAsked).toBe(0);
      await press('Stay');
      await waitFor(() => showsSwitches(true, true));
      expect(turnedOn).toEqual(['microphone', 'camera']);
      expect(cameras).toBe(1);
    });
  }

  it('in the call: says nothing about a microphone that is switched off while Stay turns on the camera', async () => {
    const first = await joinIntoRecording([]);
    await first.release();
    await screen.findByRole('button', { name: 'Stay' });
    const again = hold();
    cameraAnswer = again.until;
    await press('Stay');
    await waitFor(() => showsSwitches(true, false));
    await press('Turn off microphone');
    await again.release();
    await waitFor(() => showsSwitches(false, true));
    expect(screen.getByTestId('error').textContent).toBe('');
  });
});

describe('a join under way, while the browser asks for the camera', () => {
  /** What the media session reads each time that the page tells it to look again. */
  async function joinAndListen() {
    const camera = hold();
    cameraAnswer = camera.until;
    open(makeMeeting());
    await press('Join meeting');
    await waitFor(() => expect(cameraAsked).toBe(1));
    const heard: { mayPublish: boolean; micOn: boolean; cameraOn: boolean }[] = [];
    const { deviceChoice, isRecordingConsented } = asked;
    deviceChoice!.subscribe(() => {
      heard.push({ mayPublish: isRecordingConsented!(false), micOn: deviceChoice!.micOn, cameraOn: deviceChoice!.cameraOn });
    });
    return { heard, camera };
  }

  it('hears of a recording that the meeting names', async () => {
    const { heard, camera } = await joinAndListen();
    await act(async () => { show(makeMeeting(RECORDED)); await tick(); });
    expect(heard.at(-1)).toEqual({ mayPublish: false, micOn: true, cameraOn: true });
    await camera.release();
    await screen.findByRole('button', { name: 'Stay' });
    expect(cameras).toBe(0);
  });

  it('hears of a recording that an event names, and of its end', async () => {
    const { heard, camera } = await joinAndListen();
    const recording = { ...makeActiveRec('rec-1'), meetingId: MEETING_ID, recordingId: 'rec-1' };
    await act(async () => { recordRecordingChange(0, { ...recording, endedAt: null, endReason: null }); await tick(); });
    expect(heard.at(-1)?.mayPublish).toBe(false);
    const at = new Date(Date.now() + 1000).toISOString();
    await act(async () => { recordRecordingChange(0, { ...recording, status: 'ready', endedAt: at, updatedAt: at, endReason: null }); await tick(); });
    expect(heard.at(-1)).toEqual({ mayPublish: true, micOn: true, cameraOn: true });
    await camera.release();
    await expectCall(true, true);
  });

  it('hears that the page has left it for another meeting', async () => {
    const { heard, camera } = await joinAndListen();
    await act(async () => { show({ ...makeMeeting(), id: 'meeting-2' }); await tick(); });
    expect(heard.at(-1)).toMatchObject({ micOn: false, cameraOn: false });
    await camera.release();
    await waitFor(() => expect(cameras).toBe(0));
  });

  it('hears that the page is gone', async () => {
    const { heard, camera } = await joinAndListen();
    cleanup();
    expect(heard.at(-1)).toMatchObject({ micOn: false, cameraOn: false });
    await camera.release();
    await waitFor(() => expect(cameras).toBe(0));
  });
});

describe('let in again', () => {
  it('opens with the switches of the second wait after a refusal', async () => {
    open(as('pending'));
    await waitInLobby();
    await setAdmission('rejected');
    await phaseIs('declined');
    await setAdmission('pending');
    await phaseIs('idle');
    await waitInLobby();
    await press('Turn off microphone');
    await press('Turn off camera');
    await setAdmission('admitted');
    await expectCall(false, false);
    expect(cameraAsked).toBe(0);
  });

  it('opens with the switches of the second wait after a removal', async () => {
    open(makeMeeting());
    await press('Join meeting');
    await expectCall(true, true);
    await setAdmission('rejected');
    act(() => kick());
    await phaseIs('removed');
    showsSwitches(true, true);
    await setAdmission('pending');
    await phaseIs('idle');
    await waitInLobby();
    await press('Turn off microphone');
    await press('Turn off camera');
    await setAdmission('admitted');
    await expectCall(false, false);
    expect(cameraAsked).toBe(1);
  });
});

describe('what the switches belong to', () => {
  it('starts with both on for another signed-in person', async () => {
    open(makeMeeting());
    await press('Turn off microphone');
    await press('Turn off camera');
    act(() => changePerson());
    await waitFor(() => showsSwitches(true, true));
  });

  it('keeps the choice for another meeting', async () => {
    open(makeMeeting());
    await press('Turn off microphone');
    await act(async () => { show({ ...makeMeeting(), id: 'meeting-2' }); await tick(); });
    showsSwitches(false, true);
  });

  it('gives a copy with the two devices alone, which stays as it was', () => {
    const choice = createDeviceChoice();
    const copy = choice.copy();
    choice.choose({ micOn: false });
    expect(copy).toEqual({ micOn: true, cameraOn: true });
    expect(choice.copy()).toEqual({ micOn: false, cameraOn: true });
  });

  it('opens nothing for a join that the page has left', () => {
    const choice = createDeviceChoice();
    let isCurrent = true;
    const join = choice.whileCurrent(() => isCurrent);
    expect([join.micOn, join.cameraOn]).toEqual([true, true]);
    isCurrent = false;
    expect([join.micOn, join.cameraOn]).toEqual([false, false]);
  });
});
