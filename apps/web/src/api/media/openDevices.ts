/**
 * Turns microphone and camera on as a call opens, by what their switches show at that moment. A switch can still be
 * pressed meanwhile, because the browser can ask about a device for long. Off takes effect at once, also between the
 * two devices. A device that is switched on after its turn follows at the end.
 */
import type { DeviceChoice, LiveDeviceChoice } from './mediaSession';

const DEVICES = ['micOn', 'cameraOn'] as const;

/** `mayOpen` is asked after each device. On false nothing more goes on, and the caller turns off what is on. */
export async function openDevices(
  choice: DeviceChoice & Partial<LiveDeviceChoice>,
  mayOpen: () => boolean,
  turn: Record<keyof DeviceChoice, (on: boolean) => Promise<unknown>>
): Promise<void> {
  const asked = { micOn: false, cameraOn: false };
  const stopFollowing = choice.subscribe?.(() => {
    for (const device of DEVICES) {
      if (!asked[device] || choice[device]) continue;
      asked[device] = false;
      void turn[device](false).catch(() => undefined);
    }
  });
  const open = async (device: keyof DeviceChoice): Promise<boolean> => {
    asked[device] = choice[device];
    // A refused or missing device must not cost the join.
    await turn[device](choice[device]).catch(() => undefined);
    return mayOpen();
  };
  const findLate = () => DEVICES.find((device) => choice[device] && !asked[device]);
  try {
    for (const device of DEVICES) if (!(await open(device))) return;
    for (let late = findLate(); late; late = findLate()) if (!(await open(late))) return;
  } finally {
    stopFollowing?.();
  }
}
