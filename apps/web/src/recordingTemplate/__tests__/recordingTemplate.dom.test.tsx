import { describe, expect, it } from 'bun:test';
import { act, render, waitFor } from '@testing-library/react';
import { RecordingTemplate } from '../RecordingTemplate';
import { MISSING_PARAMS_REASON } from '../params';
import { END_RECORDING, START_RECORDING } from '../recordingSignals';
import {
  EGRESS_PARTICIPANT_KIND,
  ROOM_EVENT,
  type ParticipantLike,
  type PublicationLike,
  type RoomLike,
  type RoomListener,
  type TrackKindName,
  type TrackLike,
  type TrackSourceName,
} from '../roomLike';
import { CONNECT_FAILED_REASON } from '../roomSession';

const WS_URL = 'wss://livekit.example.test/rtc';
const TOKEN = 'token-for-test-only-1234';
const SEARCH = `?layout=speaker&${new URLSearchParams({ url: WS_URL, token: TOKEN }).toString()}`;

type AnyListener = (...args: unknown[]) => void;

class FakeTrack implements TrackLike {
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

class FakePublication implements PublicationLike {
  isSubscribed = true;
  isMuted = false;
  constructor(
    readonly source: TrackSourceName,
    readonly track: TrackLike | undefined
  ) {}
}

class FakeParticipant implements ParticipantLike {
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

class FakeRoom implements RoomLike {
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

function person(identity: string, name?: string, publications: PublicationLike[] = [], kind = 0): FakeParticipant {
  const participant = new FakeParticipant(identity, name, kind);
  for (const publication of publications) participant.publish(publication);
  return participant;
}

function publication(source: TrackSourceName, track: TrackLike | undefined, isMuted = false): FakePublication {
  const item = new FakePublication(source, track);
  item.isMuted = isMuted;
  return item;
}

function renderTemplate(
  room: FakeRoom,
  options: { search?: string; waitForPaint?: () => Promise<void> } = {}
) {
  const logs: string[] = [];
  const errors: string[] = [];
  const view = render(
    <RecordingTemplate
      room={room}
      search={options.search ?? SEARCH}
      log={(line) => logs.push(line)}
      reportError={(message) => errors.push(message)}
      waitForPaint={options.waitForPaint}
    />
  );
  return { ...view, logs, errors };
}

// Waits inside act, because the connect and the paint wait update the page outside any event.
const frames = (count = 4): Promise<void> =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 16 * count)));
const tile = (identity: string): Element | null => document.querySelector(`.tile[data-identity="${identity}"]`);
const everythingShown = (logs: string[], errors: string[]): string =>
  [...logs, ...errors, document.body.textContent ?? ''].join('\n');

describe('recording template page', () => {
  it('item 4: a missing url or token shows the error, never connects and never starts', async () => {
    const searches = [`?token=${TOKEN}`, `?url=${encodeURIComponent(WS_URL)}`];
    for (const search of searches) {
      const room = new FakeRoom();
      const { logs, errors, unmount } = renderTemplate(room, { search });
      await waitFor(() => expect(document.querySelector('.error')).not.toBeNull());
      expect(document.querySelector('.error')?.textContent).toBe(MISSING_PARAMS_REASON);
      expect(room.connectCalls).toEqual([]);
      expect(errors).toEqual(['recording template: the url or token parameter is missing']);
      await frames();
      expect(logs).not.toContain(START_RECORDING);
      const shown = everythingShown(logs, errors);
      expect(shown).not.toContain(WS_URL);
      expect(shown).not.toContain(TOKEN);
      unmount();
    }
  });

  it('item 5: a rejected connect shows the same error, never starts, and echoes no URL or token', async () => {
    const room = new FakeRoom();
    room.connectOutcome = () => Promise.reject(new Error(`signal failed at ${WS_URL}?access_token=${TOKEN}`));
    const { logs, errors } = renderTemplate(room);
    await waitFor(() => expect(document.querySelector('.error')).not.toBeNull());
    expect(document.querySelector('.error')?.textContent).toBe(CONNECT_FAILED_REASON);
    expect(errors).toEqual(['recording template: connect failed (Error)']);
    await frames();
    expect(logs).toEqual([]);
    const shown = everythingShown(logs, errors);
    expect(shown).not.toContain(WS_URL);
    expect(shown).not.toContain(TOKEN);
  });

  it('item 6: logs START_RECORDING exactly once after connect, with no participants and no tracks', async () => {
    const room = new FakeRoom();
    const { logs, errors } = renderTemplate(room);
    await waitFor(() => expect(logs).toContain(START_RECORDING));
    await frames();
    expect(logs).toEqual([START_RECORDING]);
    expect(errors).toEqual([]);
    expect(document.querySelectorAll('.tile')).toHaveLength(0);
  });

  it('item 6: START_RECORDING waits for the paint, and the frame is committed before it', async () => {
    const room = new FakeRoom();
    let paint: () => void = () => {};
    const painted = new Promise<void>((resolve) => {
      paint = resolve;
    });
    const { logs } = renderTemplate(room, { waitForPaint: () => painted });
    await frames();
    expect(document.querySelector('main')?.getAttribute('data-phase')).toBe('live');
    expect(logs).toEqual([]);
    await act(async () => {
      paint();
    });
    await waitFor(() => expect(logs).toEqual([START_RECORDING]));
  });

  it('item 7: a participant with a live mic starts once and gets an attached audio element', async () => {
    const room = new FakeRoom();
    const mic = new FakeTrack('audio', 'microphone');
    room.connectOutcome = async () => {
      room.join(person('id-jordan', 'Jordan Lee', [publication('microphone', mic)]));
    };
    const { logs } = renderTemplate(room);
    await waitFor(() => expect(logs).toContain(START_RECORDING));
    await frames();
    expect(logs).toEqual([START_RECORDING]);
    const audio = document.querySelectorAll('audio');
    expect(audio).toHaveLength(1);
    expect(mic.attached).toEqual([audio[0] as HTMLMediaElement]);
  });

  it('item 8: logs END_RECORDING once on Disconnected, and not when the last participant leaves', async () => {
    const room = new FakeRoom();
    const alex = person('id-alex', 'Alex Rivera');
    room.connectOutcome = async () => {
      room.join(alex);
    };
    const { logs } = renderTemplate(room);
    await waitFor(() => expect(logs).toEqual([START_RECORDING]));
    room.leave('id-alex');
    act(() => {
      room.emit(ROOM_EVENT.ParticipantDisconnected, alex);
    });
    expect(logs).toEqual([START_RECORDING]);
    act(() => {
      room.emit(ROOM_EVENT.Disconnected);
    });
    act(() => {
      room.emit(ROOM_EVENT.Disconnected);
    });
    expect(logs).toEqual([START_RECORDING, END_RECORDING]);
  });

  it('item 9: one tile per remote participant, initials while the camera is off, and names as text', async () => {
    const room = new FakeRoom();
    const camera = new FakeTrack('video', 'camera');
    room.connectOutcome = async () => {
      room.join(person('id-alex', 'Alex Rivera', [publication('camera', undefined)]));
      room.join(person('id-sam', 'Sam Ortiz', [publication('camera', camera)]));
      room.join(person('id-noname', '  '));
      room.join(person('id-html', '<img src=x onerror=alert(1)>'));
      room.join(person('id-egress', 'Recorder', [], EGRESS_PARTICIPANT_KIND));
    };
    renderTemplate(room);
    await waitFor(() => expect(document.querySelectorAll('.tile')).toHaveLength(4));
    expect(tile('id-egress')).toBeNull();
    expect(tile('id-alex')?.querySelector('.initials')?.textContent).toBe('AR');
    expect(tile('id-alex')?.querySelector('video')).toBeNull();
    expect(tile('id-sam')?.querySelector('video')).not.toBeNull();
    expect(tile('id-sam')?.querySelector('.initials')).toBeNull();
    expect(camera.attached).toEqual([tile('id-sam')?.querySelector('video') as HTMLMediaElement]);
    expect(tile('id-noname')?.querySelector('.name')?.textContent).toBe('id-noname');
    expect(tile('id-noname')?.querySelector('.initials')?.textContent).toBe('IN');
    expect(tile('id-html')?.querySelector('.name')?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(tile('id-html')?.querySelector('img')).toBeNull();
  });

  it('item 10: at most nine tiles, and from the tenth participant the last tile reads +N', async () => {
    const room = new FakeRoom();
    room.connectOutcome = async () => {
      for (let index = 1; index <= 10; index += 1) room.join(person(`id-${index}`, `Person ${index}`));
    };
    renderTemplate(room);
    await waitFor(() => expect(document.querySelectorAll('.tile')).toHaveLength(9));
    expect(tile('id-8')).not.toBeNull();
    expect(tile('id-9')).toBeNull();
    expect(document.querySelector('.tile.overflow')?.textContent).toBe('+2');
  });

  it('item 10: nine participants fill nine tiles, with no overflow tile', async () => {
    const room = new FakeRoom();
    room.connectOutcome = async () => {
      for (let index = 1; index <= 9; index += 1) room.join(person(`id-${index}`, `Person ${index}`));
    };
    renderTemplate(room);
    await waitFor(() => expect(document.querySelectorAll('.tile')).toHaveLength(9));
    expect(document.querySelector('.overflow')).toBeNull();
  });

  it('item 11: a subscribed screen share takes the main area and the tiles move to a strip', async () => {
    const room = new FakeRoom();
    const share = new FakeTrack('video', 'screen_share');
    room.connectOutcome = async () => {
      room.join(person('id-alex', 'Alex Rivera'));
      room.join(person('id-jordan', 'Jordan Lee', [publication('screen_share', share)]));
    };
    renderTemplate(room);
    await waitFor(() => expect(document.querySelector('.stage video')).not.toBeNull());
    expect(share.attached).toEqual([document.querySelector('.stage video') as HTMLMediaElement]);
    expect(document.querySelectorAll('.strip .tile')).toHaveLength(2);
    expect(document.querySelector('.grid')).toBeNull();
  });

  it('item 12: the first active speaker is marked, and the mark stays on the last speaker through silence', async () => {
    const room = new FakeRoom();
    const alex = person('id-alex', 'Alex Rivera');
    const jordan = person('id-jordan', 'Jordan Lee');
    room.connectOutcome = async () => {
      room.join(alex);
      room.join(jordan);
    };
    renderTemplate(room);
    await waitFor(() => expect(tile('id-alex')).not.toBeNull());
    const marked = (): Array<string | null> =>
      [...document.querySelectorAll('[data-speaking="true"]')].map((element) => element.getAttribute('data-identity'));
    expect(marked()).toEqual([]);
    act(() => {
      room.emit(ROOM_EVENT.ActiveSpeakersChanged, [jordan, alex]);
    });
    expect(marked()).toEqual(['id-jordan']);
    act(() => {
      room.emit(ROOM_EVENT.ActiveSpeakersChanged, []);
    });
    expect(marked()).toEqual(['id-jordan']);
    act(() => {
      room.emit(ROOM_EVENT.ActiveSpeakersChanged, [alex]);
    });
    expect(marked()).toEqual(['id-alex']);
  });

  it('item 13: a subscribed audio track gets a hidden audio element, removed when it unsubscribes', async () => {
    const room = new FakeRoom();
    const mic = new FakeTrack('audio', 'microphone');
    const { logs } = renderTemplate(room);
    await waitFor(() => expect(logs).toContain(START_RECORDING));
    const jordan = person('id-jordan', 'Jordan Lee', [publication('microphone', mic)]);
    room.join(jordan);
    act(() => {
      room.emit(ROOM_EVENT.TrackSubscribed, mic, jordan.trackPublications.values().next().value, jordan);
    });
    const audio = document.querySelector('audio');
    expect(audio).not.toBeNull();
    expect(audio?.hidden).toBe(true);
    expect(mic.attached).toEqual([audio as HTMLMediaElement]);
    act(() => {
      room.emit(ROOM_EVENT.TrackUnsubscribed, mic, jordan.trackPublications.values().next().value, jordan);
    });
    expect(document.querySelectorAll('audio')).toHaveLength(0);
    expect(mic.detached).toEqual([audio as HTMLMediaElement]);
  });

  it('item 14: connects with autoSubscribe and rebuilds the view on every track and roster event', async () => {
    const room = new FakeRoom();
    const { logs } = renderTemplate(room);
    await waitFor(() => expect(logs).toContain(START_RECORDING));
    expect(room.connectCalls).toEqual([{ url: WS_URL, token: TOKEN, options: { autoSubscribe: true } }]);

    const sam = person('id-sam', 'Sam Ortiz');
    room.join(sam);
    act(() => {
      room.emit(ROOM_EVENT.ParticipantConnected, sam);
    });
    expect(tile('id-sam')).not.toBeNull();

    const camera = new FakeTrack('video', 'camera');
    const cameraPublication = publication('camera', camera);
    sam.publish(cameraPublication);
    act(() => {
      room.emit(ROOM_EVENT.TrackSubscribed, camera, cameraPublication, sam);
    });
    expect(tile('id-sam')?.querySelector('video')).not.toBeNull();

    cameraPublication.isMuted = true;
    act(() => {
      room.emit(ROOM_EVENT.TrackMuted, cameraPublication, sam);
    });
    expect(tile('id-sam')?.querySelector('video')).toBeNull();
    expect(tile('id-sam')?.querySelector('.initials')?.textContent).toBe('SO');

    cameraPublication.isMuted = false;
    act(() => {
      room.emit(ROOM_EVENT.TrackUnmuted, cameraPublication, sam);
    });
    expect(tile('id-sam')?.querySelector('video')).not.toBeNull();

    sam.name = 'Samantha Ortiz';
    act(() => {
      room.emit(ROOM_EVENT.ParticipantNameChanged, 'Samantha Ortiz', sam);
    });
    expect(tile('id-sam')?.querySelector('.name')?.textContent).toBe('Samantha Ortiz');

    room.leave('id-sam');
    act(() => {
      room.emit(ROOM_EVENT.ParticipantDisconnected, sam);
    });
    expect(tile('id-sam')).toBeNull();
    expect(logs).toEqual([START_RECORDING]);
  });

  it('item 16: no fetch and no cookie read from load through START_RECORDING', async () => {
    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    let cookieReads = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return Promise.reject(new Error('the template page must not fetch'));
    }) as typeof fetch;
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get() {
        cookieReads += 1;
        return '';
      },
    });
    try {
      const room = new FakeRoom();
      room.connectOutcome = async () => {
        room.join(person('id-alex', 'Alex Rivera', [publication('microphone', new FakeTrack('audio', 'microphone'))]));
      };
      const { logs } = renderTemplate(room);
      await waitFor(() => expect(logs).toContain(START_RECORDING));
      expect(fetchCalls).toBe(0);
      expect(cookieReads).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      delete (document as unknown as Record<string, unknown>).cookie;
    }
  });
});
