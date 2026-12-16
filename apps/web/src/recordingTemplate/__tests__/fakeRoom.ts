// Test doubles for the recording page. The test drives the room by hand through the RoomLike shape.
import type {
  ParticipantLike,
  PublicationLike,
  RoomLike,
  RoomListener,
  TrackKindName,
  TrackLike,
  TrackSourceName,
} from '../roomLike';

export const WS_URL = 'wss://livekit.example.test/rtc';
export const TOKEN = 'token-for-test-only-1234';
export const SEARCH = `?layout=speaker&${new URLSearchParams({ url: WS_URL, token: TOKEN }).toString()}`;

type AnyListener = (...args: unknown[]) => void;

export class FakeTrack implements TrackLike {
  readonly attached: HTMLMediaElement[] = [];
  readonly detached: HTMLMediaElement[] = [];
  constructor(
    readonly kind: TrackKindName,
    readonly source: TrackSourceName
  ) {}
  attach(element: HTMLMediaElement): HTMLMediaElement {
    this.attached.push(element);
    return element;
  }
  detach(element: HTMLMediaElement): void {
    this.detached.push(element);
  }
}

export class FakePublication implements PublicationLike {
  isSubscribed = true;
  isMuted = false;
  constructor(
    readonly source: TrackSourceName,
    readonly track: TrackLike | undefined
  ) {}
}

export class FakeParticipant implements ParticipantLike {
  readonly trackPublications = new Map<string, PublicationLike>();
  name: string | undefined;
  constructor(
    readonly identity: string,
    name: string | undefined,
    readonly kind: number
  ) {
    this.name = name;
  }
  publish(publication: PublicationLike): void {
    this.trackPublications.set(`${this.identity}:${this.trackPublications.size}`, publication);
  }
}

export class FakeRoom implements RoomLike {
  readonly remoteParticipants = new Map<string, FakeParticipant>();
  readonly connectCalls: Array<{ url: string; token: string; options: { autoSubscribe: boolean } }> = [];
  connectOutcome: () => Promise<unknown> = () => Promise.resolve();
  private readonly listeners = new Map<string, Set<AnyListener>>();

  connect(url: string, token: string, options: { autoSubscribe: boolean }): Promise<unknown> {
    this.connectCalls.push({ url, token, options });
    return this.connectOutcome();
  }
  on(event: string, listener: RoomListener): this {
    const set = this.listeners.get(event) ?? new Set<AnyListener>();
    set.add(listener as AnyListener);
    this.listeners.set(event, set);
    return this;
  }
  off(event: string, listener: RoomListener): this {
    this.listeners.get(event)?.delete(listener as AnyListener);
    return this;
  }
  /** The events that have at least one listener right now. */
  listenedEvents(): string[] {
    return [...this.listeners].filter(([, set]) => set.size > 0).map(([event]) => event);
  }
  join(participant: FakeParticipant): void {
    this.remoteParticipants.set(participant.identity, participant);
  }
  leave(identity: string): void {
    this.remoteParticipants.delete(identity);
  }
  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }
}

export function person(identity: string, name?: string, publications: PublicationLike[] = [], kind = 0): FakeParticipant {
  const participant = new FakeParticipant(identity, name, kind);
  for (const item of publications) participant.publish(item);
  return participant;
}

export function publication(source: TrackSourceName, track: TrackLike | undefined, isMuted = false): FakePublication {
  const item = new FakePublication(source, track);
  item.isMuted = isMuted;
  return item;
}
