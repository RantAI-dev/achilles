import { describe, expect, it } from 'bun:test';
import { createDevicesGoingOff } from '../devicesGoingOff';

const allOn = {
  identity: 'alex-morgan', userId: 'user-1', isLocal: true, micOn: true, cameraOn: true, screenSharing: true,
  screenShareAudioOn: true, isSpeaking: true, handRaised: false,
};

describe('devices the session is turning off', () => {
  for (const [device, off] of [
    ['microphone', { micOn: false, isSpeaking: false }],
    ['camera', { cameraOn: false }],
    ['screenShare', { screenSharing: false, screenShareAudioOn: false }],
  ] as const) {
    it(`count as off until the last call has settled, also a failed one (${device})`, async () => {
      let settled = 0;
      const goingOff = createDevicesGoingOff(() => { settled += 1; });
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      const calls = [goingOff.follow(device, first.promise), goingOff.follow(device, second.promise)];
      expect(goingOff.apply(allOn)).toEqual({ ...allOn, ...off });
      first.resolve();
      await calls[0];
      expect([goingOff.apply(allOn), settled]).toEqual([{ ...allOn, ...off }, 1]);
      second.reject(new Error('busy'));
      await calls[1];
      expect([goingOff.apply(allOn), settled]).toEqual([allOn, 2]);
    });
  }
});
