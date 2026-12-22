import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import { BubbleAttachment } from '../BubbleAttachment';
import { fitPeaks } from '../state/voicePeaks';

/** The one element the player keeps for its whole life, as the browser would give it. */
class FakeAudio extends EventTarget {
  static last: FakeAudio;
  src = '';
  currentTime = 0;
  playbackRate = 1;
  ended = false;
  paused = true;
  constructor() {
    super();
    FakeAudio.last = this;
  }
  /** The source at each call of play(), to see whether the real sound or the silent unlock started. */
  played: string[] = [];
  play() {
    this.played.push(this.src.startsWith('data:') ? 'silence' : this.src);
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
}
const RealAudio = globalThis.Audio;

const requests: string[] = [];
let sound: () => Promise<Response> = async () => new Response('sound');
const transport: Transport = {
  async request<T>(req: TransportRequest): Promise<T> {
    requests.push(req.path);
    return { blob: {}, download: { method: 'GET', url: `https://blobs.example${req.path}`, expiresAt: '' } } as T;
  },
};
const runtime: RuntimeHandle = {
  router: { auth: transport, forFeature: () => transport, external: () => async () => sound() },
  setActingUser() {},
  resetDemo() {},
};

function Voice({ id, sender, self = false, age = 0, size = 5 }: { id: string; sender: string; self?: boolean; age?: number; size?: number }) {
  return (
    <div data-message-id={`m-${id}`}>
      <BubbleAttachment
        conversationId="c1"
        attachment={{ blobId: id, filename: 'Voice message 0.14.m4a', contentType: 'audio/mp4', sizeBytes: size } as never}
        senderId={sender}
        sentAt={new Date(Date.now() - age).toISOString()}
        isSelf={self}
        userId="me"
      />
    </div>
  );
}

function mount(children: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <main>{children}</main>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

const plays = () => screen.getAllByRole('button', { name: /^Play voice message/ });

/** What the browser tells the page about what is on screen. */
class FakeObserver {
  static all: FakeObserver[] = [];
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {
    FakeObserver.all.push(this);
  }
  observe() {}
  disconnect() {}
  show() {
    this.callback([{ isIntersecting: true }]);
  }
}
const showAll = () => act(() => FakeObserver.all.forEach((o) => o.show()));

beforeEach(() => {
  requests.length = 0;
  if (FakeAudio.last) FakeAudio.last.played = [];
  sound = async () => new Response('sound');
  FakeObserver.all = [];
  globalThis.IntersectionObserver = FakeObserver as never;
  globalThis.Audio = FakeAudio as never;
  window.localStorage.clear();
  resetAllStores();
});
afterEach(() => {
  cleanup();
  resetAllStores();
  globalThis.Audio = RealAudio;
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
});

describe('voice message in the timeline', () => {
  it('plays, changes speed, and jumps to a point in the waveform', async () => {
    mount(<Voice id="a1" sender="jordan" />);
    expect(plays()[0].getAttribute('aria-label')).toBe('Play voice message, 0:14, not played yet');
    fireEvent.click(plays()[0]);
    await screen.findByRole('button', { name: 'Pause' });
    expect(FakeAudio.last.paused).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Playback speed, 1×' }));
    expect(FakeAudio.last.playbackRate).toBe(1.5);
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(FakeAudio.last.currentTime).toBe(2);
    expect(slider.getAttribute('aria-valuetext')).toBe('0:02 of 0:14');

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    // Started once, so it is not marked as new any more; pressing again goes on from the same point.
    expect(plays()[0].getAttribute('aria-label')).toBe('Play voice message, 0:14');
    fireEvent.click(plays()[0]);
    expect(FakeAudio.last.currentTime).toBe(2);
  });

  it('goes on with the next unheard message of the same person, and stops there', async () => {
    mount(
      <>
        <Voice id="b1" sender="jordan" />
        <Voice id="b2" sender="jordan" />
        <Voice id="b3" sender="maya" />
      </>
    );
    fireEvent.click(plays()[0]);
    await waitFor(() => expect(FakeAudio.last.paused).toBe(false));
    act(() => void FakeAudio.last.dispatchEvent(new Event('ended')));
    await waitFor(() => expect(plays()).toHaveLength(2));
    expect(document.querySelector('[data-message-id="m-b2"] [aria-label="Pause"]')).not.toBeNull();
    act(() => void FakeAudio.last.dispatchEvent(new Event('ended')));
    expect(plays()).toHaveLength(3);
    expect(plays()[2].getAttribute('aria-label')).toContain('not played yet');
  });

  it('marks neither own nor old messages as new', () => {
    mount(
      <>
        <Voice id="c1" sender="me" self />
        <Voice id="c2" sender="jordan" age={15 * 24 * 60 * 60 * 1000} />
      </>
    );
    expect(plays().map((b) => b.getAttribute('aria-label'))).toEqual(Array(2).fill('Play voice message, 0:14'));
  });

  it('stops when its room is left', async () => {
    const view = mount(<Voice id="d1" sender="jordan" />);
    fireEvent.click(plays()[0]);
    await waitFor(() => expect(FakeAudio.last.paused).toBe(false));
    view.unmount();
    expect(FakeAudio.last.paused).toBe(true);
  });
});

describe('loading the sound', () => {
  it('fetches nothing for a bubble that is not on screen, and the sound on the first press', async () => {
    mount(<Voice id="e1" sender="jordan" />);
    await new Promise((r) => setTimeout(r, 30));
    expect(requests).toHaveLength(0);
    fireEvent.click(plays()[0]);
    await screen.findByRole('button', { name: 'Pause' });
    expect(requests).toHaveLength(1);
  });

  it('fetches a bubble once it is on screen, but never one over the size cap', async () => {
    mount(
      <>
        <Voice id="e2" sender="jordan" />
        <Voice id="e3" sender="jordan" size={50 * 1024 * 1024} />
      </>
    );
    showAll();
    await waitFor(() => expect(requests).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(requests).toHaveLength(1);
  });

  it('starts the shared element inside the press, before the sound has arrived', async () => {
    let arrive: (() => void) | null = null;
    sound = () => new Promise((resolve) => (arrive = () => resolve(new Response('sound'))));
    mount(<Voice id="e4" sender="jordan" />);
    fireEvent.click(plays()[0]);
    // Nothing has been fetched yet, but play() already ran inside the press.
    expect(FakeAudio.last.played).toEqual(['silence']);
    expect(screen.getByRole('button', { name: 'Loading, press to cancel' })).toBeTruthy();
    await waitFor(() => expect(arrive).not.toBeNull());
    arrive!();
    await screen.findByRole('button', { name: 'Pause' });
    expect(FakeAudio.last.played).toHaveLength(2);
    expect(FakeAudio.last.played[1].startsWith('blob:')).toBe(true);
  });

  it('lets a second press cancel the wait', async () => {
    sound = () => new Promise(() => {});
    mount(<Voice id="e5" sender="jordan" />);
    fireEvent.click(plays()[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Loading, press to cancel' }));
    expect(plays()).toHaveLength(1);
  });

  it('says "Couldn\'t load" after a failed press, in plain text', async () => {
    sound = async () => new Response('no', { status: 500 });
    mount(<Voice id="e6" sender="jordan" />);
    fireEvent.click(plays()[0]);
    await screen.findByText("Couldn't load", {}, { timeout: 5000 });
    expectAbsent(screen.queryByRole('alert'));
  });
});

describe('the waveform', () => {
  const RealContext = globalThis.OfflineAudioContext;
  const realFetch = globalThis.fetch;
  let decoded = 0;
  let fail = false;
  beforeEach(() => {
    decoded = 0;
    fail = false;
    globalThis.fetch = (async () => new Response('sound')) as never;
    globalThis.OfflineAudioContext = class {
      decodeAudioData() {
        decoded += 1;
        return fail
          ? Promise.reject(new Error('no'))
          : Promise.resolve({ getChannelData: () => Float32Array.from({ length: 340 }, (_, i) => (i < 170 ? 0.1 : 0.9)) });
      }
    } as never;
  });
  afterEach(() => {
    globalThis.OfflineAudioContext = RealContext;
    globalThis.fetch = realFetch;
  });
  const heights = () => Array.from(document.querySelectorAll('i')).map((bar) => (bar as HTMLElement).style.height);

  it('is drawn from the real sound once the bubble is on screen', async () => {
    mount(<Voice id="w1" sender="jordan" />);
    expect(new Set(heights()).size).toBe(1);
    showAll();
    await waitFor(() => expect(new Set(heights()).size).toBeGreaterThan(1));
  });

  it('is tried once for a sound that cannot be read, even when the bubble comes back', async () => {
    fail = true;
    const view = mount(<Voice id="w2" sender="jordan" />);
    showAll();
    await waitFor(() => expect(decoded).toBe(1));
    view.unmount();
    mount(<Voice id="w2" sender="jordan" />);
    showAll();
    await new Promise((r) => setTimeout(r, 50));
    expect(decoded).toBe(1);
    expect(requests).toHaveLength(1);
    expect(new Set(heights()).size).toBe(1);
  });
});

describe('jumping with the pointer', () => {
  const box = { left: 0, width: 100, top: 0, height: 10, right: 100, bottom: 10, x: 0, y: 0, toJSON: () => ({}) };

  it('starts a message that is not playing yet at the tapped point', async () => {
    mount(<Voice id="s1" sender="jordan" />);
    const wave = document.querySelector('span[aria-hidden="true"].flex')!.parentElement as HTMLElement;
    wave.getBoundingClientRect = () => box as DOMRect;
    fireEvent.click(wave, { clientX: 50 });
    await screen.findByRole('button', { name: 'Pause' });
    expect(FakeAudio.last.currentTime).toBe(7);
  });

  it('follows a press and a drag on the waveform while playing', async () => {
    mount(<Voice id="s2" sender="jordan" />);
    fireEvent.click(plays()[0]);
    await screen.findByRole('button', { name: 'Pause' });
    const slider = screen.getByRole('slider');
    slider.getBoundingClientRect = () => box as DOMRect;
    slider.setPointerCapture = () => {};
    slider.hasPointerCapture = () => true;
    fireEvent.pointerDown(slider, { clientX: 50, pointerId: 1 });
    expect(FakeAudio.last.currentTime).toBe(7);
    fireEvent.pointerMove(slider, { clientX: 25, pointerId: 1 });
    expect(FakeAudio.last.currentTime).toBe(3.5);
    fireEvent.pointerMove(slider, { clientX: 500, pointerId: 1 });
    expect(FakeAudio.last.currentTime).toBeCloseTo(13.9, 5);
  });

  it('answers the slider keys of the ARIA pattern', async () => {
    mount(<Voice id="s3" sender="jordan" />);
    fireEvent.click(plays()[0]);
    await screen.findByRole('button', { name: 'Pause' });
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'PageUp' });
    expect(FakeAudio.last.currentTime).toBe(10);
    fireEvent.keyDown(slider, { key: 'ArrowDown' });
    expect(FakeAudio.last.currentTime).toBe(8);
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(FakeAudio.last.currentTime).toBe(0);
    fireEvent.keyDown(slider, { key: 'End' });
    expect(FakeAudio.last.currentTime).toBeCloseTo(13.9, 5);
  });
});

it('fits any recording into the same number of bars, the loudest full height', () => {
  const bars = fitPeaks([0, 0.2, 0.4, 0.1], 4);
  expect(bars).toEqual([0.1, 0.5, 1, 0.25]);
  expect(fitPeaks([0.3], 34)).toHaveLength(34);
  expect(fitPeaks([], 3)).toEqual([0.1, 0.1, 0.1]);
});
