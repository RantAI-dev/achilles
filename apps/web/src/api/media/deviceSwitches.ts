/**
 * Remembers which of this person's devices are turned off, from the moment of the call. The client
 * itself learns it only after a track that is still on its way has gone out.
 *
 * Turned on again after that, a device first waits until the earlier calls for it are done. The
 * client would otherwise answer with the track that was just turned off.
 */

type Switch = (on: boolean, ...rest: unknown[]) => Promise<unknown>;
type SwitchName = 'setMicrophoneEnabled' | 'setCameraEnabled' | 'setScreenShareEnabled';
export type SwitchingParticipant = Partial<Record<SwitchName, Switch>>;

/** The client's names of the sources each switch stands for. */
const SOURCES: Record<SwitchName, string[]> = {
  setMicrophoneEnabled: ['microphone'],
  setCameraEnabled: ['camera'],
  setScreenShareEnabled: ['screen_share', 'screen_share_audio'],
};

/** Returns the question whether a source is turned off now. */
export function followDeviceSwitches(participant: SwitchingParticipant): (source: string) => boolean {
  const off = new Set<string>();
  for (const name of Object.keys(SOURCES) as SwitchName[]) {
    const turn = participant[name]?.bind(participant);
    if (!turn) continue;
    const running = new Set<Promise<unknown>>();
    let calls = 0;
    let lastOff = 0;
    participant[name] = async (on, ...rest) => {
      calls += 1;
      const call = calls;
      if (!on) {
        lastOff = call;
        SOURCES[name].forEach((source) => off.add(source));
      } else if (SOURCES[name].some((source) => off.has(source))) {
        await Promise.allSettled(running);
        if (lastOff > call) return undefined;
        SOURCES[name].forEach((source) => off.delete(source));
      }
      const done = turn(on, ...rest);
      running.add(done);
      const settled = () => { running.delete(done); };
      done.then(settled, settled);
      return done;
    };
  }
  return (source) => off.has(source);
}
