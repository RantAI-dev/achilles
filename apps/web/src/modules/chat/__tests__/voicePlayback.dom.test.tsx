import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
}
const RealAudio = globalThis.Audio;

const transport: Transport = {
  async request<T>(req: TransportRequest): Promise<T> {
    return { blob: {}, download: { method: 'GET', url: `https://blobs.example${req.path}`, expiresAt: '' } } as T;
  },
};
const runtime: RuntimeHandle = {
  router: { auth: transport, forFeature: () => transport, external: () => async () => new Response('sound') },
  setActingUser() {},
  resetDemo() {},
};

function Voice({ id, sender, self = false, age = 0 }: { id: string; sender: string; self?: boolean; age?: number }) {
  return (
    <div data-message-id={`m-${id}`}>
      <BubbleAttachment
        conversationId="c1"
        attachment={{ blobId: id, filename: 'Voice message 0.14.m4a', contentType: 'audio/mp4', sizeBytes: 5 } as never}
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
    <QueryClientProvider client={new QueryClient()}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <main>{children}</main>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

const plays = () => screen.getAllByRole('button', { name: /^Play voice message/ });

beforeEach(() => {
  globalThis.Audio = FakeAudio as never;
  window.localStorage.clear();
  resetAllStores();
});
afterEach(() => {
  cleanup();
  resetAllStores();
  globalThis.Audio = RealAudio;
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

it('fits any recording into the same number of bars, the loudest full height', () => {
  const bars = fitPeaks([0, 0.2, 0.4, 0.1], 4);
  expect(bars).toEqual([0.1, 0.5, 1, 0.25]);
  expect(fitPeaks([0.3], 34)).toHaveLength(34);
  expect(fitPeaks([], 3)).toEqual([0.1, 0.1, 0.1]);
});
