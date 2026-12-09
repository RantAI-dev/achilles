import { describe, expect, it } from 'bun:test';
import { requireDeviceSwitched, toDeviceOptions } from '../deviceOptions';

describe('toDeviceOptions', () => {
  it('drops entries without an id and the default and communications aliases', () => {
    const options = toDeviceOptions(
      [
        { deviceId: 'default', label: 'Default - Built-in microphone' },
        { deviceId: 'communications', label: 'Communications - Built-in microphone' },
        { deviceId: '', label: 'Nothing' },
        { deviceId: 'mic-1', label: 'Built-in microphone' },
        { deviceId: 'mic-2', label: 'Headset microphone' },
      ],
      'audioinput'
    );
    expect(options).toEqual([
      { deviceId: 'mic-1', label: 'Built-in microphone' },
      { deviceId: 'mic-2', label: 'Headset microphone' },
    ]);
  });

  it('labels an unnamed device by its position among the kept devices', () => {
    const options = toDeviceOptions(
      [
        { deviceId: 'default', label: '' },
        { deviceId: 'cam-a', label: '' },
        { deviceId: 'cam-b', label: '   ' },
        { deviceId: 'cam-c', label: 'USB camera' },
      ],
      'videoinput'
    );
    expect(options.map((o) => o.label)).toEqual(['Camera 1', 'Camera 2', 'USB camera']);
  });

  it('uses the Microphone noun for audio inputs', () => {
    expect(toDeviceOptions([{ deviceId: 'mic', label: '' }], 'audioinput')).toEqual([
      { deviceId: 'mic', label: 'Microphone 1' },
    ]);
  });
});

describe('requireDeviceSwitched', () => {
  it('throws when LiveKit reports that the switch did not happen', () => {
    expect(() => requireDeviceSwitched(false)).toThrow('Could not change the device');
  });

  it('returns quietly when the switch happened', () => {
    expect(() => requireDeviceSwitched(true)).not.toThrow();
  });
});
