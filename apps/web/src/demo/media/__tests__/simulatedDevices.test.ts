import { describe, expect, it } from 'bun:test';
import { createFixtureRosterSource } from '../rosterSource';
import { createSimulatedAdapter } from '../simulatedSession';
import { createSimulatedDevices } from '../simulatedDevices';

const MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01';
const ALEX_ID = '94bcde57-5863-5a56-8dac-48bc39c90cef';

describe('createSimulatedDevices', () => {
  it('lists two devices per kind and keeps the switched one active', async () => {
    const devices = createSimulatedDevices();
    const mics = await devices.listDevices('audioinput');
    const cams = await devices.listDevices('videoinput');
    expect(mics.map((m) => m.label)).toEqual(['Built-in microphone', 'Headset microphone']);
    expect(cams.map((c) => c.label)).toEqual(['Built-in camera', 'USB camera']);

    expect(devices.getActiveDevice('audioinput')).toBe(mics[0].deviceId);
    await devices.switchDevice('audioinput', mics[1].deviceId);
    expect(devices.getActiveDevice('audioinput')).toBe(mics[1].deviceId);
    expect(devices.getActiveDevice('videoinput')).toBe(cams[0].deviceId);
  });

  it('rejects an id that is not in the list and keeps the active one', async () => {
    const devices = createSimulatedDevices();
    const before = devices.getActiveDevice('videoinput');
    await expect(devices.switchDevice('videoinput', 'nope')).rejects.toThrow('Could not change the device');
    expect(devices.getActiveDevice('videoinput')).toBe(before);
  });
});

describe('simulated session devices', () => {
  it('exposes the device members on the session the stage gets', async () => {
    const session = await createSimulatedAdapter(createFixtureRosterSource()).connect({
      serverUrl: 'demo://stage',
      token: 'demo-token',
      identity: ALEX_ID,
      userId: ALEX_ID,
      meetingId: MEETING_ID,
      micOn: true,
      cameraOn: false,
    });
    const mics = await session.listDevices?.('audioinput');
    expect(mics?.length).toBe(2);
    await session.switchDevice?.('audioinput', mics?.[1].deviceId ?? '');
    expect(session.getActiveDevice?.('audioinput')).toBe(mics?.[1].deviceId);
    await session.leave();
  });
});
