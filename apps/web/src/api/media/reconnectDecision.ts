/**
 * What a reconnect does with the devices, and when the page hears of it. Every cut and the end of the session start a
 * new number, so that what belongs to an earlier reconnect is dropped.
 */
import type { KeptTracks } from './keptTracks';

/** Longest wait for the devices to go off before a reconnect is reported. */
const DEVICES_OFF_CAP_MS = 1000;

export function createReconnectDecision(params: {
  kept: KeptTracks;
  mayPublish: () => boolean;
  turnDevicesOff: () => Promise<void>;
  /** The connection is there again. It ends with `decide`. */
  onBack: () => void;
  report: () => void;
}) {
  const { kept, mayPublish, turnDevicesOff, onBack, report } = params;
  let number = 0;
  let isCut = false;
  return {
    /** From a full reconnect on, no track goes out until `decide`. A short one keeps its connection. */
    begin(isFull: boolean): void {
      number += 1;
      isCut = true;
      if (isFull) kept.begin();
    },
    /** Where a hold is due, the devices go off as a full reconnect begins. */
    turnOffIfDue(): void {
      if (!mayPublish()) void turnDevicesOff();
    },
    /** A full restart can end with the state `Connected` and without the event `Reconnected`. */
    expectBack(): void {
      if (!isCut) return;
      const own = number;
      // A cut that begins before this runs has its own way back.
      queueMicrotask(() => { if (isCut && own === number) onBack(); });
    },
    decide(): void {
      isCut = false;
      if (mayPublish()) {
        kept.end(true);
        report();
        return;
      }
      const own = number;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<void>((resolve) => { timer = setTimeout(resolve, DEVICES_OFF_CAP_MS); });
      // A device the browser still asks about sends nothing, and the client looks for its track for ten seconds.
      // The page asks the server without waiting for that. Turned on again, the device waits (deviceSwitches.ts).
      // The same holds for a short reconnect without a new connection.
      const off = turnDevicesOff();
      kept.end(false);
      void Promise.race([off, cap]).then(() => {
        clearTimeout(timer);
        if (own === number) report();
      });
    },
    end(): void {
      number += 1;
      isCut = false;
      kept.drop();
    },
  };
}
