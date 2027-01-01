/**
 * Remembers which of this person's devices are turned off, from the moment of the call. The client
 * itself learns it only after a track that is still on its way has gone out.
 *
 * Turned on again after that, a device first waits until the earlier calls for it are done. The
 * client would otherwise answer with the track that was just turned off. During a full reconnect it waits for the
 * decision after it (keptTracks.ts). A call that turns it off and does not end is waited for only for a while. The device
 * then stays off, and the call that turns it on fails.
 *
 * The browser can refuse to put the track of a device on the sender that it had before. Microphone and camera then get
 * a new capture on a sender of their own. A share is stopped, and the call that started it fails.
 */
import type { KeptTracks } from './keptTracks';
import type { SenderGate } from './senderGate';
import { settledWithin } from './settledWithin';

/** Longest wait for a device to be off before it is turned on again. */
const OFF_CAP_MS = 3000;

type Switch = (on: boolean, ...rest: unknown[]) => Promise<unknown>;
type SwitchName = 'setMicrophoneEnabled' | 'setCameraEnabled' | 'setScreenShareEnabled';
export type SwitchingParticipant = Partial<Record<SwitchName, Switch>>;

export interface DeviceSwitches {
  isOff(source: string | undefined): boolean;
  /** Off, or being turned on right now. */
  isSwitching(source: string | undefined): boolean;
}

interface Senders {
  gate?: SenderGate;
  /** Runs in the same step as a call that turns a device off. */
  onOff(): void;
  unpublish(track: object): Promise<unknown> | undefined;
}

/** The client's names of the sources each switch stands for. */
const SOURCES: Record<SwitchName, string[]> = {
  setMicrophoneEnabled: ['microphone'],
  setCameraEnabled: ['camera'],
  setScreenShareEnabled: ['screen_share', 'screen_share_audio'],
};

export function followDeviceSwitches(participant: SwitchingParticipant, kept: KeptTracks | undefined, { gate, onOff, unpublish }: Senders): DeviceSwitches {
  const off = new Set<string>();
  const turningOn: string[] = [];
  /** The tracks that their senders do not carry. On a connection that is being replaced the senders do not say. */
  const findSilent = async (sources: string[], hasFailed = false) => {
    if (!gate || kept?.isWaiting()) return [];
    const missing = await gate.missing({ sources, isAskedAgain: !hasFailed });
    return kept?.isWaiting() ? [] : missing;
  };
  /** Takes back a track that its sender does not carry. A new capture that never got there is stopped as well. */
  const takeBackSilent = async (sources: string[], hasFailed: boolean): Promise<boolean> => {
    const missing = await findSilent(sources, hasFailed);
    await Promise.all(missing.map(async ({ track, wanted }) => {
      wanted.stop?.();
      await unpublish(track)?.catch(() => undefined);
    }));
    return missing.length > 0;
  };
  /** The client would answer with a share that it could not turn off, and ask for no window. False when it stays. */
  const endLastShare = async (sources: string[]): Promise<boolean> => {
    const left = gate?.tracksOf(sources) ?? [];
    await settledWithin(Promise.allSettled(left.map((track) => unpublish(track))), OFF_CAP_MS);
    return !gate || gate.tracksOf(sources).length === 0;
  };
  for (const name of Object.keys(SOURCES) as SwitchName[]) {
    const turn = participant[name]?.bind(participant);
    if (!turn) continue;
    const running = { on: new Set<Promise<unknown>>(), off: new Set<Promise<unknown>>() };
    let calls = 0;
    let lastOff = 0;
    const turnOn = async (call: number, rest: unknown[]): Promise<unknown> => {
      const answer = await turn(true, ...rest).then((value) => ({ value }), (error: unknown) => ({ error }));
      const isShare = name === 'setScreenShareEnabled';
      if (!isShare && (await takeBackSilent(SOURCES[name], 'error' in answer)) && lastOff < call) {
        const second = await turn(true, ...rest);
        if (await takeBackSilent(SOURCES[name], false)) throw new Error('The browser did not send the device');
        return second;
      }
      if ('error' in answer) throw answer.error;
      // Picture and sound of a share are one thing, and the browser starts another one only from a click.
      if (isShare && (await findSilent(SOURCES[name])).length > 0 && lastOff < call) {
        await participant[name]?.(false);
        throw new Error('The browser did not send the whole share');
      }
      return answer.value;
    };
    participant[name] = async (on, ...rest) => {
      calls += 1;
      const call = calls;
      if (!on) {
        lastOff = call;
        for (const source of SOURCES[name]) {
          off.add(source);
          kept?.stop(source);
        }
        onOff();
      } else {
        // The browser asks for a window only right after a click, so a new share does not wait for the decision here.
        const pending = () => kept?.pending(SOURCES[name], name !== 'setScreenShareEnabled');
        for (let wait = pending(); wait; wait = pending()) await wait;
        if (kept?.hasEnded() || lastOff > call) return undefined;
        if (SOURCES[name].some((source) => off.has(source))) {
          const turningOff = Promise.allSettled(running.off);
          // The browser can ask the person about a device for long, and what turns that one off waits for it too.
          await Promise.allSettled(running.on);
          const isDone = await settledWithin(turningOff, OFF_CAP_MS);
          if (lastOff > call) return undefined;
          if (!isDone) throw new Error('The device is still being turned off');
          if (name === 'setScreenShareEnabled' && !(await endLastShare(SOURCES[name]))) throw new Error('The last share could not be ended');
          if (lastOff > call) return undefined;
          SOURCES[name].forEach((source) => off.delete(source));
          gate?.turnedOn(SOURCES[name]);
        }
        turningOn.push(...SOURCES[name]);
      }
      const done = on ? turnOn(call, rest) : turn(on, ...rest);
      const own = on ? running.on : running.off;
      own.add(done);
      const settled = () => {
        own.delete(done);
        if (on) for (const source of SOURCES[name]) turningOn.splice(turningOn.indexOf(source), 1);
      };
      done.then(settled, settled);
      return done;
    };
  }
  const isOff = (source: string | undefined): boolean => source !== undefined && off.has(source);
  return { isOff, isSwitching: (source) => isOff(source) || (source !== undefined && turningOn.includes(source)) };
}
