// What the gate asks each sender for, on senders that are as slow as the test wants.
import { describe, expect, it, jest } from 'bun:test';
import { createSenderGate } from '../senderGate';

interface Medium { id: string }
const medium = (id: string): Medium => ({ id });
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

/** The browser's sender: it makes its changes one after the other, and here only when the test lets it. */
class SlowSender {
  /** Every track it carried, with `null` for none. */
  readonly carried: (string | null)[];
  readonly asked: (string | null)[] = [];
  private underWay: { next: Medium | null; done: () => void; fail: (error: Error) => void }[] = [];
  constructor(public track: Medium | null) { this.carried = [track?.id ?? null]; }
  replaceTrack(next: unknown): Promise<void> {
    this.asked.push((next as Medium | null)?.id ?? null);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.underWay.push({ next: next as Medium | null, done: resolve, fail: reject });
    return promise;
  }
  /** Finishes the oldest change under way. */
  async finish(): Promise<void> {
    const change = this.underWay.shift();
    if (!change) throw new Error('no change is under way');
    this.carry(change.next);
    change.done();
    await settle();
  }
  async refuse(): Promise<void> {
    this.underWay.shift()!.fail(new Error('InvalidModificationError'));
    await settle();
  }
  async finishAll(): Promise<void> { while (this.underWay.length > 0) await this.finish(); }
  carry(next: Medium | null): void { this.track = next; this.carried.push(next?.id ?? null); }
}

interface LocalTrack { sender?: SlowSender; mediaStreamTrack: Medium }

function gated() {
  const listeners: ((sender: SlowSender, track: LocalTrack) => void)[] = [];
  const gate = createSenderGate({
    localParticipant: { on: (_event: string, listener: (sender: SlowSender, track: LocalTrack) => void) => listeners.push(listener) },
  });
  /** The client says that it has a sender for a track. */
  const report = (sender: SlowSender, id: string): LocalTrack => {
    const track: LocalTrack = { sender, mediaStreamTrack: medium(id) };
    for (const listener of listeners) listener(sender, track);
    return track;
  };
  /** The client makes a sender for a track. */
  const create = (id: string) => {
    const sender = new SlowSender(medium(id));
    return { sender, track: report(sender, id) };
  };
  /** The track leaves its sender, which the browser empties by itself. */
  const leave = (track: LocalTrack) => {
    if (track.sender?.track) track.sender.carry(null);
    track.sender = undefined;
  };
  /** The browser gives a sender that is free to another track. */
  const reuse = (sender: SlowSender, id: string) => {
    sender.carry(medium(id));
    return report(sender, id);
  };
  return { gate, create, leave, reuse, report };
}

describe('a gate that closes and opens while a sender is slow', () => {
  it('never lets a track onto the sender for a gate that is closed again', async () => {
    const { gate, create } = gated();
    const { sender } = create('mic');
    gate.close();
    gate.open();
    gate.close();
    await settle();
    await sender.finishAll();
    expect([sender.track, sender.carried.slice(1).filter((id) => id !== null)]).toEqual([null, []]);
    gate.open();
    await sender.finishAll();
    expect(sender.track?.id).toBe('mic');
  });

  it('lets a track wait for the last of two changes that are under way', async () => {
    const { gate, create } = gated();
    const { sender } = create('mic');
    sender.replaceTrack(medium('mic-2')).catch(() => undefined);
    gate.close();
    await sender.finish();
    gate.open();
    await settle();
    expect(sender.asked).toEqual(['mic-2', null]);
    await sender.finishAll();
    expect(sender.track?.id).toBe('mic-2');
  });

  it('asks for the track that is wanted when its turn comes, and for that one only', async () => {
    const { gate, create } = gated();
    const { sender } = create('camera');
    gate.close();
    gate.open();
    sender.replaceTrack(medium('camera-2')).catch(() => undefined);
    sender.replaceTrack(medium('camera-3')).catch(() => undefined);
    await sender.finishAll();
    expect(sender.carried).toEqual(['camera', null, 'camera-3']);
  });

  it('asks for the track also after a change that the browser refused', async () => {
    const { gate, create } = gated();
    const { sender } = create('mic');
    gate.close();
    gate.open();
    await sender.refuse();
    await sender.finishAll();
    expect(sender.asked).toEqual([null, 'mic']);
  });

  it('empties the sender without waiting for a change that never ends', async () => {
    const { gate, create } = gated();
    const { sender } = create('mic');
    sender.replaceTrack(medium('mic-2')).catch(() => undefined);
    gate.close();
    expect(sender.asked).toEqual(['mic-2', null]);
  });

  it('hands a change on at once when none is under way, and tells the client how it ended', async () => {
    const { create } = gated();
    const { sender } = create('mic');
    const changing = sender.replaceTrack(medium('mic-2'));
    expect(sender.asked).toEqual(['mic-2']);
    await sender.refuse();
    expect(await changing.then(() => 'done', () => 'refused')).toBe('refused');
    sender.replaceTrack(null).catch(() => undefined);
    expect(sender.asked).toEqual(['mic-2', null]);
  });

  it('leaves out a track that has left its sender while it waited', async () => {
    const { gate, create, leave } = gated();
    const { sender, track } = create('share');
    gate.close();
    gate.open();
    leave(track);
    await sender.finishAll();
    expect([sender.track, sender.asked]).toEqual([null, [null]]);
  });
});

describe('a sender that another track uses again', () => {
  it('stays empty while the gate is closed, and carries the new track when it opens', async () => {
    const { gate, create, leave, reuse } = gated();
    const { sender, track } = create('share');
    leave(track);
    gate.close();
    reuse(sender, 'share-2');
    expect(sender.asked).toEqual([null]);
    await sender.finishAll();
    expect(sender.track === null).toBe(true);
    gate.open();
    await sender.finishAll();
    expect(sender.track?.id).toBe('share-2');
  });

  it('carries the new track also when an earlier change has emptied the sender before the client reports it', async () => {
    const { gate, create, leave, report } = gated();
    const { sender, track } = create('share');
    gate.close();
    leave(track);
    report(sender, 'share-2');
    await sender.finishAll();
    gate.open();
    await sender.finishAll();
    expect(sender.track?.id).toBe('share-2');
  });

  it('carries the new track when a change for the track before it ends after the client reported it', async () => {
    const { create, leave, reuse } = gated();
    const { sender, track } = create('share');
    sender.replaceTrack(null).catch(() => undefined);
    leave(track);
    reuse(sender, 'share-2');
    await sender.finishAll();
    expect(sender.track?.id).toBe('share-2');
  });

  it('is asked once for each change, however often it was used', async () => {
    const { gate, create, leave, reuse } = gated();
    const { sender, track } = create('share');
    leave(track);
    leave(reuse(sender, 'share-2'));
    reuse(sender, 'share-3');
    gate.close();
    expect(sender.asked).toEqual([null]);
    await sender.finishAll();
    gate.open();
    expect(sender.asked).toEqual([null, 'share-3']);
  });
});

describe('a device that stops at once, on a browser that has not emptied its sender yet', () => {
  interface Capture extends Medium { enabled: boolean; readyState: string; stop(): void }
  const capture = (id: string): Capture => ({ id, enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } });

  /** A local track of the client, which mutes it by disabling what it captures. */
  function device(source: string, id = source) {
    const unmuted: (() => void)[] = [];
    const track = {
      source, isMuted: false, sender: new SlowSender(capture(id)) as SlowSender | undefined,
      mediaStreamTrack: capture(id),
      on(_event: 'unmuted', listener: () => void) { unmuted.push(listener); },
      mute() { track.isMuted = true; track.mediaStreamTrack.enabled = false; },
      unmute() { track.isMuted = false; track.mediaStreamTrack.enabled = true; for (const listener of unmuted) listener(); },
    };
    track.sender!.track = track.mediaStreamTrack;
    return track;
  }
  function room(...tracks: ReturnType<typeof device>[]) {
    const off = new Set<string>();
    const listeners: ((sender: SlowSender, track: ReturnType<typeof device>) => void)[] = [];
    const gate = createSenderGate(
      { localParticipant: { on: (_event: string, listener: (typeof listeners)[number]) => listeners.push(listener) } },
      (source) => off.has(source ?? '')
    );
    const publish = (track: ReturnType<typeof device>) => { for (const listener of listeners) listener(track.sender!, track); };
    tracks.forEach(publish);
    return {
      gate, publish,
      stop(...sources: string[]) { for (const source of sources) off.add(source); gate.stopTurnedOff(); },
      turnOn(...sources: string[]) { for (const source of sources) off.delete(source); gate.turnedOn(sources); },
    };
  }
  /** What the sender lets out now. */
  const heard = ({ sender }: { sender?: SlowSender }): string | null => {
    const track = sender?.track as Capture | null | undefined;
    return track?.enabled && track.readyState === 'live' ? track.id : null;
  };

  it('is silent in the same step, with both tracks of a share, and nothing else is', async () => {
    const [mic, picture, sound, camera] = [device('microphone'), device('screen_share'), device('screen_share_audio'), device('camera')];
    const { stop, turnOn } = room(mic, picture, sound, camera);
    stop('microphone', 'screen_share', 'screen_share_audio');
    expect([mic, picture, sound, camera].map(heard)).toEqual([null, null, null, 'camera']);
    turnOn('microphone');
    await mic.sender!.finishAll();
    await settle();
    await mic.sender!.finishAll();
    expect([mic, picture, sound].map(heard)).toEqual(['microphone', null, null]);
  });

  it('ends a share, and gives nothing of it back', async () => {
    const [picture, sound] = [device('screen_share'), device('screen_share_audio')];
    const { gate, stop, turnOn } = room(picture, sound);
    stop('screen_share', 'screen_share_audio');
    expect([picture, sound].map(({ mediaStreamTrack }) => mediaStreamTrack.readyState)).toEqual(['ended', 'ended']);
    expect(gate.tracksOf(['screen_share', 'screen_share_audio'])).toEqual([picture, sound]);
    await picture.sender!.refuse();
    await sound.sender!.finish();
    turnOn('screen_share', 'screen_share_audio');
    await settle();
    expect([heard(picture), heard(sound), picture.sender!.asked, sound.sender!.asked]).toEqual([null, null, [null], [null]]);
  });

  it('is silent on a sender that refuses to be emptied, and goes on when it is turned on', async () => {
    const mic = device('microphone');
    const { stop, turnOn } = room(mic);
    stop('microphone');
    await mic.sender!.refuse();
    expect([mic.sender!.track?.id, heard(mic)]).toEqual(['microphone', null]);
    turnOn('microphone');
    expect(heard(mic)).toBe('microphone');
  });

  it('is silent with a track that was on its way to the sender', async () => {
    const mic = device('microphone');
    const { stop } = room(mic);
    const [onItsWay, next] = [capture('mic-2'), capture('mic-3')];
    mic.sender!.replaceTrack(onItsWay).catch(() => undefined);
    mic.sender!.replaceTrack(next).catch(() => undefined);
    stop('microphone');
    await mic.sender!.finish();
    expect([mic.sender!.track?.id, heard(mic)]).toEqual(['mic-2', null]);
    await mic.sender!.finishAll();
    expect(mic.sender!.track).toBeNull();
  });

  it('stays silent when the client unmutes it or makes a new sender for it meanwhile', () => {
    const mic = device('microphone');
    const { stop, publish } = room(mic);
    mic.mute();
    stop('microphone');
    mic.unmute();
    expect(heard(mic)).toBeNull();
    const again = device('microphone', 'mic-2');
    publish(again);
    expect(heard(again)).toBeNull();
  });

  it('does not miss a camera that the client has muted, whose capture ends with that', async () => {
    const camera = device('camera');
    const { gate } = room(camera);
    camera.mediaStreamTrack.readyState = 'ended';
    camera.mute();
    expect(await gate.missing()).toEqual([]);
  });

  it('waits for the browser when the client empties a sender while its device is being turned on', async () => {
    jest.useFakeTimers();
    try {
      const mic = device('microphone');
      const listeners: ((sender: SlowSender, track: typeof mic) => void)[] = [];
      createSenderGate({ localParticipant: { on: (_event: string, listener: (typeof listeners)[number]) => listeners.push(listener) } }, () => false, () => true);
      for (const listener of listeners) listener(mic.sender!, mic);
      const answers: string[] = [];
      mic.sender!.replaceTrack(null).then(() => answers.push('emptied'), () => answers.push('failed'));
      await settle();
      jest.advanceTimersByTime(5_000);
      await settle();
      expect(answers).toEqual([]);
      await mic.sender!.finish();
      expect(answers).toEqual(['emptied']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('misses a track that the browser was asked for once more and never put on the sender', async () => {
    jest.useFakeTimers();
    try {
      const mic = device('microphone');
      const { gate } = room(mic);
      mic.sender!.track = null;
      let missing: object[] | null = null;
      void gate.missing().then((found) => { missing = found.map(({ track }) => track); });
      await settle();
      expect([mic.sender!.asked, missing]).toEqual([['microphone'], null]);
      jest.advanceTimersByTime(2_000);
      await settle();
      expect(missing as object[] | null).toEqual([mic]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves a track silent that the client has muted, until the client unmutes it', async () => {
    const mic = device('microphone');
    const { stop, turnOn } = room(mic);
    stop('microphone');
    mic.mute();
    turnOn('microphone');
    await mic.sender!.finishAll();
    await settle();
    await mic.sender!.finishAll();
    expect([mic.sender!.track?.id, heard(mic)]).toEqual(['microphone', null]);
    mic.unmute();
    expect(heard(mic)).toBe('microphone');
    // It is the client's again: a mute after that is not taken back.
    mic.mute();
    turnOn('microphone');
    expect(heard(mic)).toBeNull();
  });
});
