// What the local tracks send can be stopped and started again without turning a device off.
import { describe, expect, it } from 'bun:test';
import { createSendingPause } from '../sendingPause';

const EVENTS = { published: 'localTrackPublished', resumed: 'upstreamResumed' };

/** A local track as the client keeps it: paused or not, and it says when it sends again. */
class Track {
  isUpstreamPaused = false;
  /** Without a sender the client cannot pause a track, and leaves its flag as it is. */
  hasSender = true;
  fails = false;
  private listeners = new Set<() => void>();
  constructor(readonly name: string) {}
  async pauseUpstream() {
    if (this.fails) throw new Error('not supported');
    if (this.hasSender) this.isUpstreamPaused = true;
  }
  async resumeUpstream() {
    if (!this.isUpstreamPaused) return;
    this.isUpstreamPaused = false;
    for (const listener of [...this.listeners]) listener();
  }
  on(event: string, listener: () => void) { if (event === EVENTS.resumed) this.listeners.add(listener); return this; }
  off(event: string, listener: () => void) { if (event === EVENTS.resumed) this.listeners.delete(listener); return this; }
}

function room(...names: string[]) {
  const tracks = names.map((name) => new Track(name));
  const handlers: (() => void)[] = [];
  const fake = {
    // One publication has no track yet, as while a device is being started.
    localParticipant: { trackPublications: { values: () => [...tracks.map((track) => ({ track })), { track: undefined }] } },
    on(event: string, handler: () => void) { if (event === EVENTS.published) handlers.push(handler); return fake; },
  };
  const sending = () => tracks.filter((track) => !track.isUpstreamPaused).map((track) => track.name).join(' ') || 'nothing';
  const publish = (name: string) => {
    const track = new Track(name);
    tracks.push(track);
    for (const handler of handlers) handler();
    return track;
  };
  const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
  return { ...createSendingPause(fake, EVENTS), tracks, sending, publish, settle };
}

describe('a pause of what this person sends', () => {
  it('stops every local track at once and starts each again', async () => {
    const r = room('mic', 'camera', 'share', 'share sound');
    await r.pauseSending();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    expect(r.sending()).toBe('mic camera share share sound');
  });

  it('stops a track again that the client started again by itself', async () => {
    const r = room('mic', 'camera');
    await r.pauseSending();
    // As when a device comes back, or its track is replaced.
    await r.tracks[1]!.resumeUpstream();
    await r.settle();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    await r.tracks[1]!.pauseUpstream();
    await r.tracks[1]!.resumeUpstream();
    await r.settle();
    expect(r.sending()).toBe('mic camera');
  });

  it('stops a track that is published while it lasts, and none after it', async () => {
    const r = room('mic');
    r.publish('share');
    await r.settle();
    expect(r.sending()).toBe('mic share');
    await r.pauseSending();
    r.publish('camera');
    await r.settle();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    r.publish('share sound');
    await r.settle();
    expect(r.sending()).toBe('mic share camera share sound');
  });

  it('stops the others when one track cannot be stopped, and starts all again', async () => {
    const r = room('mic', 'camera', 'share');
    r.tracks[1]!.fails = true;
    await r.pauseSending();
    expect(r.sending()).toBe('camera');
    r.tracks[1]!.fails = false;
    await r.resumeSending();
    expect(r.sending()).toBe('mic camera share');
  });

  it('ends for a track that was stopped right before, in the order of the calls', async () => {
    const r = room('mic', 'camera');
    const pausing = r.pauseSending();
    const resuming = r.resumeSending();
    await Promise.all([pausing, resuming]);
    await r.settle();
    expect(r.sending()).toBe('mic camera');
  });

  it('can be ended twice, and without having begun', async () => {
    const r = room('mic');
    await r.resumeSending();
    await r.pauseSending();
    await r.resumeSending();
    await r.resumeSending();
    expect(r.sending()).toBe('mic');
  });
});
