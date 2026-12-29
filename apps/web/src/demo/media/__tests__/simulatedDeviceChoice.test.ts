// The simulated call opens with what the switches show when its camera is there.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { DeviceChoice } from '../../../api/media/mediaSession';
import { createFixtureRosterSource } from '../rosterSource';
import { createSimulatedAdapter } from '../simulatedSession';

const ALEX_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const ownDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
let asked = 0;
let stopped = 0;
let give = (): void => undefined;

beforeEach(() => {
  asked = 0;
  stopped = 0;
  const getUserMedia = () => {
    asked += 1;
    return new Promise((resolve) => { give = () => resolve({ getTracks: () => [{ stop: () => { stopped += 1; } }] }); });
  };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
});
afterEach(() => {
  if (ownDevices) Object.defineProperty(navigator, 'mediaDevices', ownDevices);
  else delete (navigator as unknown as Record<string, unknown>).mediaDevices;
});

function join(shown: { micOn: boolean; cameraOn: boolean }, atStart: DeviceChoice) {
  return createSimulatedAdapter(createFixtureRosterSource()).connect({
    serverUrl: 'demo://stage', token: 'demo-token', identity: ALEX_ID, userId: ALEX_ID, meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
    ...atStart, deviceChoice: Object.assign(shown, { subscribe: () => () => undefined }),
  });
}
const local = (session: Awaited<ReturnType<typeof join>>) => {
  const { micOn, cameraOn } = session.getSnapshot().participants.find((p) => p.isLocal)!;
  return { micOn, cameraOn };
};

describe('the simulated call and the switches before it', () => {
  it('does not ask for a camera that the switch shows off', async () => {
    const session = await join({ micOn: false, cameraOn: false }, { micOn: true, cameraOn: true });
    expect(asked).toBe(0);
    expect(local(session)).toEqual({ micOn: false, cameraOn: false });
    await session.leave();
  });

  it('stops the camera that was switched off while the browser asked', async () => {
    const shown = { micOn: true, cameraOn: true };
    const joining = join(shown, { micOn: true, cameraOn: true });
    Object.assign(shown, { micOn: false, cameraOn: false });
    give();
    const session = await joining;
    expect(stopped).toBe(1);
    expect(local(session)).toEqual({ micOn: false, cameraOn: false });
    await session.leave();
  });

  it('turns on the microphone that was switched on while the browser asked', async () => {
    const shown = { micOn: false, cameraOn: true };
    const joining = join(shown, { micOn: false, cameraOn: true });
    shown.micOn = true;
    give();
    const session = await joining;
    expect(stopped).toBe(0);
    expect(local(session)).toEqual({ micOn: true, cameraOn: true });
    await session.leave();
  });
});
