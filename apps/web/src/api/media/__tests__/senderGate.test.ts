// What the gate asks each sender for, on senders that are as slow as the test wants.
import { describe, expect, it } from 'bun:test';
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
    void sender.replaceTrack(medium('mic-2'));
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
    void sender.replaceTrack(medium('camera-2'));
    void sender.replaceTrack(medium('camera-3'));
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
    void sender.replaceTrack(medium('mic-2'));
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
    void sender.replaceTrack(null);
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
    void sender.replaceTrack(null);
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
