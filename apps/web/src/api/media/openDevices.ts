/**
 * Turns microphone and camera on as a call opens, by what their switches show at that moment. A switch can still be
 * pressed meanwhile, because the browser can ask about a device for long. Off takes effect at once, also between the
 * two devices. A device that is switched on after its turn follows at the end.
 */
import type { DeviceChoice, LiveDeviceChoice } from './mediaSession';

type Device = keyof DeviceChoice;
const DEVICES = ['micOn', 'cameraOn'] as const;

/**
 * `mayOpen` is asked right before each device goes on. On false nothing more goes on, and the caller turns off what is
 * on. Every device that was switched off here is off by the end, or has failed to go off, so the session then says what
 * is really on.
 */
export async function openDevices(
  choice: DeviceChoice & Partial<LiveDeviceChoice>,
  mayOpen: () => boolean,
  turn: Record<Device, (on: boolean) => Promise<unknown>>
): Promise<void> {
  const asked = { micOn: false, cameraOn: false };
  const goingOff = new Map<Device, Promise<unknown>>();
  /** Switch-offs of a device that the browser refused. Only another try at that device waits for them. */
  const refusedOff = new Map<Device, Promise<unknown>>();
  const stopFollowing = choice.subscribe?.(() => {
    for (const device of DEVICES) {
      if (!asked[device] || choice[device]) continue;
      asked[device] = false;
      goingOff.set(device, Promise.allSettled([goingOff.get(device), turn[device](false)]));
    }
  });
  const open = async (device: Device): Promise<boolean> => {
    if (choice[device] && !mayOpen()) return false;
    asked[device] = choice[device];
    // A refused or missing device must not cost the join. Nothing of it is on, and the client would look for its track
    // for ten seconds before it answers a switch-off. That one began during this call: none is noted when it begins.
    await turn[device](choice[device]).catch(() => {
      const off = goingOff.get(device);
      if (off) refusedOff.set(device, off);
      goingOff.delete(device);
    });
    return true;
  };
  const untilOff = async (): Promise<void> => {
    while (goingOff.size > 0) {
      for (const [device, done] of goingOff) {
        await done;
        if (goingOff.get(device) === done) goingOff.delete(device);
      }
    }
  };
  /** The next device to turn on, once no switch-off is left that it would wait behind after `mayOpen` was asked. */
  const nextLate = async (): Promise<Device | undefined> => {
    for (;;) {
      await untilOff();
      const late = DEVICES.find((device) => choice[device] && !asked[device]);
      const off = late && refusedOff.get(late);
      if (!off) return late;
      refusedOff.delete(late);
      goingOff.set(late, off);
    }
  };
  try {
    for (const device of DEVICES) if (!(await open(device))) return;
    for (let late = await nextLate(); late; late = await nextLate()) if (!(await open(late))) return;
  } finally {
    await untilOff();
    stopFollowing?.();
  }
}
