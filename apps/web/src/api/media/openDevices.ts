/**
 * Turns microphone and camera on as a call opens, by what their switches show at that moment. A switch can still be
 * pressed meanwhile, because the browser can ask about a device for long. Off takes effect at once, also between the
 * two devices. A device that is switched on after its turn follows at the end.
 */
import type { DeviceChoice, LiveDeviceChoice } from './mediaSession';

type Device = keyof DeviceChoice;
const DEVICES = ['micOn', 'cameraOn'] as const;

/**
 * `mayOpen` is asked right before each device goes on, before each wait for a switch-off, and at each call of what
 * `follow` hands out. On false everything that is on, or on its way, goes off at once. It goes on again when the answer
 * changes back before the end. Every device that was switched off here is off by the end, or has failed to go off, so the
 * session then says what is really on.
 */
export async function openDevices(
  choice: DeviceChoice & Partial<LiveDeviceChoice>,
  mayOpen: () => boolean,
  turn: Record<Device, (on: boolean) => Promise<unknown>>,
  follow: (check: (() => void) | null) => void = () => undefined
): Promise<void> {
  const asked = { micOn: false, cameraOn: false };
  const goingOff = new Map<Device, Promise<unknown>>();
  /** Switch-offs of a device that the browser refused. Only another try at that device waits for them. */
  const refusedOff = new Map<Device, Promise<unknown>>();
  const refused = new Set<Device>();
  /** Turned off because of `mayOpen`, since the last try at the device. */
  const held = new Set<Device>();
  let wake = (): void => undefined;
  const turnOff = (device: Device): void => {
    asked[device] = false;
    goingOff.set(device, Promise.allSettled([goingOff.get(device), turn[device](false)]));
  };
  const stopFollowing = choice.subscribe?.(() => {
    for (const device of DEVICES) if (asked[device] && !choice[device]) turnOff(device);
    wake();
  });
  const check = (): void => {
    if (mayOpen()) return;
    for (const device of DEVICES) {
      if (!asked[device] || refused.has(device)) continue;
      held.add(device);
      turnOff(device);
    }
  };
  follow(() => {
    check();
    wake();
  });
  const open = async (device: Device): Promise<void> => {
    if (choice[device] && !mayOpen()) return;
    asked[device] = choice[device];
    refused.delete(device);
    held.delete(device);
    // A refused or missing device must not cost the join. Nothing of it is on, and the client would look for its track
    // for ten seconds before it answers a switch-off. That one began during this call: none is noted when it begins.
    await turn[device](choice[device]).catch(() => {
      const off = goingOff.get(device);
      if (off) {
        refusedOff.set(device, off);
        void off.then(() => { if (refusedOff.get(device) === off) refusedOff.delete(device); });
      }
      goingOff.delete(device);
      refused.add(device);
      // Only a press asks the browser again.
      if (held.has(device)) asked[device] = choice[device];
    });
  };
  const untilOff = async (): Promise<void> => {
    for (;;) {
      check();
      const [next] = goingOff;
      if (!next) return;
      const [device, done] = next;
      await done;
      if (goingOff.get(device) === done) goingOff.delete(device);
    }
  };
  try {
    for (const device of DEVICES) {
      check();
      await open(device);
    }
    for (;;) {
      // First, so that a device does not wait behind its own switch-off after `mayOpen` was asked.
      await untilOff();
      const late = DEVICES.find((device) => choice[device] && !asked[device]);
      if (!late || !mayOpen()) return;
      const off = refusedOff.get(late);
      // Up to ten seconds, so a press or another answer of `mayOpen` ends this wait.
      if (off) await Promise.race([off, new Promise<void>((resolve) => { wake = resolve; })]);
      else await open(late);
    }
  } finally {
    await untilOff();
    follow(null);
    stopFollowing?.();
  }
}
