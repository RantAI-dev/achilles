/**
 * Turns microphone and camera on as a call opens, by what their switches show at that moment. A switch can still be
 * pressed meanwhile, because the browser can ask about a device for long. Off takes effect at once, also between the
 * two devices. A device that is switched on after its turn follows at the end.
 */
import type { DeviceChoice } from './mediaSession';

type Device = keyof DeviceChoice;
const DEVICES = ['micOn', 'cameraOn'] as const;

/** Runs `listener` when a switch or the answer of `mayOpen` can have changed, with `muted` when the host muted a device. */
export type FollowJoin = (listener: (muted?: Device) => void) => () => void;

/**
 * `mayOpen` is asked right before each device goes on, before each wait for a switch-off, and at each call of the
 * listener. On false everything that is on, or on its way, goes off at once. It goes on again when the answer changes
 * back before the end, unless the browser refused it or the host muted it: after that only a press turns it on. Every
 * device that was switched off here is off by the end, or has failed to go off, so the session then says what is on.
 */
export async function openDevices(
  choice: DeviceChoice,
  follow: FollowJoin,
  mayOpen: () => boolean,
  turn: Record<Device, (on: boolean) => Promise<unknown>>
): Promise<void> {
  const shown = { micOn: choice.micOn, cameraOn: choice.cameraOn };
  /** On, or on its way. */
  const on = new Set<Device>();
  /** Why a device that is not on is still to be turned on: its switch was pressed since its turn, or `mayOpen` said no. */
  const pressed = new Set<Device>();
  const held = new Set<Device>();
  const goingOff = new Map<Device, Promise<unknown>>();
  /** Switch-offs of a device that the browser refused. Only another try at that device waits for them. */
  const refusedOff = new Map<Device, Promise<unknown>>();
  let wake = (): void => undefined;
  const turnOff = (device: Device): void => {
    on.delete(device);
    goingOff.set(device, Promise.allSettled([goingOff.get(device), turn[device](false)]));
  };
  const check = (): void => {
    if (mayOpen()) return;
    for (const device of [...on]) {
      held.add(device);
      turnOff(device);
    }
  };
  const stopFollowing = follow((muted) => {
    for (const device of DEVICES) {
      if (choice[device] === shown[device]) continue;
      shown[device] = choice[device];
      pressed.add(device);
      if (!choice[device] && on.has(device)) turnOff(device);
    }
    if (muted) for (const devices of [on, pressed, held]) devices.delete(muted);
    check();
    wake();
  });
  const open = async (device: Device): Promise<void> => {
    if (choice[device] && !mayOpen()) return void held.add(device);
    pressed.delete(device);
    held.delete(device);
    if (choice[device]) on.add(device);
    // A refused or missing device must not cost the join. Nothing of it is on, and the client would look for its track
    // for ten seconds before it answers a switch-off. That one began during this call: none is noted when it begins.
    await turn[device](choice[device]).catch(() => {
      on.delete(device);
      held.delete(device);
      const off = goingOff.get(device);
      if (!off) return;
      goingOff.delete(device);
      refusedOff.set(device, off);
      void off.then(() => { if (refusedOff.get(device) === off) refusedOff.delete(device); });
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
      const late = DEVICES.find((device) => choice[device] && !on.has(device) && (pressed.has(device) || held.has(device)));
      if (!late || !mayOpen()) return;
      const off = refusedOff.get(late);
      // Up to ten seconds, so whatever the listener hears ends this wait.
      if (off) await Promise.race([off, new Promise<void>((resolve) => { wake = resolve; })]);
      else await open(late);
    }
  } finally {
    await untilOff();
    stopFollowing();
  }
}
