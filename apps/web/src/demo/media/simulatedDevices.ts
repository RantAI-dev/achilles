// The two devices per kind the simulated stage offers, so the device chevron has a list to show.
import type { MediaDeviceKindIn, MediaDeviceOption } from '../../api/media/mediaSession';

const DEVICES: Record<MediaDeviceKindIn, MediaDeviceOption[]> = {
  audioinput: [
    { deviceId: 'sim-mic-built-in', label: 'Built-in microphone' },
    { deviceId: 'sim-mic-headset', label: 'Headset microphone' },
  ],
  videoinput: [
    { deviceId: 'sim-cam-built-in', label: 'Built-in camera' },
    { deviceId: 'sim-cam-usb', label: 'USB camera' },
  ],
};

export interface SimulatedDevices {
  listDevices(kind: MediaDeviceKindIn): Promise<MediaDeviceOption[]>;
  getActiveDevice(kind: MediaDeviceKindIn): string | undefined;
  switchDevice(kind: MediaDeviceKindIn, deviceId: string): Promise<void>;
}

/** One device list per session: the first device of each kind starts active. */
export function createSimulatedDevices(): SimulatedDevices {
  const active: Record<MediaDeviceKindIn, string> = {
    audioinput: DEVICES.audioinput[0].deviceId,
    videoinput: DEVICES.videoinput[0].deviceId,
  };
  return {
    async listDevices(kind) {
      return DEVICES[kind].map((device) => ({ ...device }));
    },
    getActiveDevice(kind) {
      return active[kind];
    },
    async switchDevice(kind, deviceId) {
      if (!DEVICES[kind].some((device) => device.deviceId === deviceId)) {
        throw new Error('Could not change the device');
      }
      active[kind] = deviceId;
    },
  };
}
