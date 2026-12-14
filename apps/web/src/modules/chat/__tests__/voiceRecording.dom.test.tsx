import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import { Composer } from '../Composer';
import { OutgoingVoices } from '../OutgoingVoiceBubble';
import { useVoiceOutbox } from '../state/voiceOutbox';

class FakeRecorder {
  static isTypeSupported = (mime: string) => mime.startsWith('audio/mp4');
  static last: FakeRecorder;
  state = 'recording';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    FakeRecorder.last = this;
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['sound']) });
    this.onstop?.();
  }
}

let track: { stop: () => void; ended: () => void; addEventListener: (type: string, fn: () => void) => void; live: boolean };
let allow: () => Promise<unknown>;
let uploads: { filename: string; contentType: string }[];
let online: boolean;
let sends: unknown[][];
const before = { recorder: globalThis.MediaRecorder, devices: navigator.mediaDevices };
const setDevices = (value: unknown) => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value });

const transport: Transport = {
  async request<T>(req: TransportRequest): Promise<T> {
    if (req.path === '/v1/blobs') {
      uploads.push(req.body as never);
      return { blob: { id: 'v-1' }, upload: { method: 'PUT', url: 'https://blobs.example/up', headers: [] } } as T;
    }
    return { blob: { id: 'v-1', status: 'ready' } } as T;
  },
};
const runtime: RuntimeHandle = {
  router: {
    auth: transport,
    forFeature: () => transport,
    external: () => async () => new Response(null, { status: online ? 200 : 500 }),
  },
  setActingUser() {},
  resetDemo() {},
};

const Outbox = ({ scope }: { scope: string }) => <OutgoingVoices items={useVoiceOutbox(scope, () => false)} />;

function mount(conversationId = 'c1') {
  const view = (id: string) => (
    <QueryClientProvider client={new QueryClient()}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <Outbox scope={id} />
          <Composer
            conversation={{ id, kind: 'channel', name: 'Room' } as never}
            replyTarget={{ messageId: 'q-1', senderName: 'Jordan', snippet: 'Hi' }}
            onSend={(...args) => {
              sends.push(args);
              return Promise.resolve({ id: 'm-1' });
            }}
          />
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(view(conversationId));
  return { open: (id: string) => rerender(view(id)) };
}

const mic = () => screen.getByRole('button', { name: 'Record voice message' });
const AT = { clientX: 300, clientY: 700, pointerId: 1, button: 0 };
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

beforeEach(() => {
  track = { live: true, stop: () => void (track.live = false), ended: () => {}, addEventListener: (_, fn) => void (track.ended = fn) };
  allow = async () => ({ getTracks: () => [track], getAudioTracks: () => [track] });
  uploads = [];
  sends = [];
  online = true;
  globalThis.MediaRecorder = FakeRecorder as never;
  setDevices({ getUserMedia: () => allow() });
});
afterEach(() => {
  cleanup();
  resetAllStores();
  globalThis.MediaRecorder = before.recorder;
  setDevices(before.devices);
});

describe('recording a voice message', () => {
  it('is the microphone only while the field is empty', () => {
    mount();
    expect(mic()).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hi' } });
    expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(false);
  });

  it('records while held and sends on release, with the quote it was started on', async () => {
    mount();
    fireEvent.pointerDown(mic(), AT);
    await screen.findByText('Slide to cancel');
    await wait(900);
    fireEvent.pointerUp(mic(), AT);
    await waitFor(() => expect(sends).toEqual([['', ['v-1'], undefined, 'q-1']]));
    expect(uploads[0]).toMatchObject({ filename: 'Voice message 0.01.m4a', contentType: 'audio/mp4' });
    expect(track.live).toBe(false);
    await waitFor(() => expect(screen.queryByTestId('outgoing-voice')).toBeNull());
  });

  it('slides left to cancel and up to go on hands free', async () => {
    mount();
    fireEvent.pointerDown(mic(), AT);
    await screen.findByText('Slide to cancel');
    fireEvent.pointerMove(mic(), { ...AT, clientX: 180 });
    expect(track.live).toBe(false);
    expect(screen.queryByText('Slide to cancel')).toBeNull();

    track.live = true;
    fireEvent.pointerUp(mic(), AT);
    fireEvent.pointerDown(mic(), AT);
    await screen.findByText('Slide to cancel');
    fireEvent.pointerMove(mic(), { ...AT, clientY: 620 });
    await screen.findByRole('button', { name: 'Stop and listen' });
    expect(track.live).toBe(true);
    expect(sends).toEqual([]);
  });

  it('starts hands free with one tap; Esc deletes it and keeps the room open', async () => {
    let closed = false;
    const onKey = () => {
      closed = true;
    };
    document.body.addEventListener('keydown', onKey);
    mount();
    fireEvent.pointerDown(mic(), AT);
    await wait(0);
    const button = screen.getByRole('button', { name: 'Record voice message' });
    fireEvent.pointerUp(button, AT);
    fireEvent.click(button, { detail: 1 });
    await screen.findByRole('button', { name: 'Delete recording' });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Send voice message' }), { key: 'Escape' });
    document.body.removeEventListener('keydown', onKey);
    expect(mic()).toBeTruthy();
    expect([closed, track.live, sends.length]).toEqual([false, false, 0]);
  });

  it('stops to listen before sending', async () => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and listen' }));
    await screen.findByRole('group', { name: 'Voice message, not sent yet' });
    expect(track.live).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Send voice message' }));
    await waitFor(() => expect(sends).toHaveLength(1));
  });

  it('keeps a message that did not upload, and sends it on Try again', async () => {
    online = false;
    mount();
    fireEvent.click(mic(), { detail: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Send voice message' }));
    const again = await screen.findByRole('button', { name: 'Try again' });
    expect(sends).toEqual([]);
    online = true;
    fireEvent.click(again);
    await waitFor(() => expect(sends).toHaveLength(1));
  });

  it('sends once when Send is pressed twice', async () => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    const send = await screen.findByRole('button', { name: 'Send voice message' });
    act(() => {
      send.click();
      send.click();
    });
    await waitFor(() => expect(sends).toHaveLength(1));
    await wait(30);
    expect(sends).toHaveLength(1);
  });

  it('keeps what was said when the microphone is lost, and starts the next one fresh', async () => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    await screen.findByRole('button', { name: 'Stop and listen' });
    act(() => {
      FakeRecorder.last.stop();
      track.ended();
    });
    await screen.findByRole('group', { name: 'Voice message, not sent yet' });
    expect(track.live).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Delete recording' }));
    const first = FakeRecorder.last;
    fireEvent.click(mic(), { detail: 0 });
    await screen.findByRole('button', { name: 'Stop and listen' });
    expect(FakeRecorder.last).not.toBe(first);
    expect(FakeRecorder.last.state).toBe('recording');
  });

  it('says what to do when the microphone is blocked', async () => {
    allow = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
    mount();
    fireEvent.click(mic(), { detail: 0 });
    expect((await screen.findByRole('alert')).textContent).toContain('Microphone is blocked');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops the recording and frees the microphone when the room is left', async () => {
    const { open } = mount();
    fireEvent.click(mic(), { detail: 0 });
    await screen.findByRole('button', { name: 'Delete recording' });
    open('c2');
    await waitFor(() => expect(track.live).toBe(false));
    expect(mic()).toBeTruthy();
    expect(sends).toEqual([]);
  });
});
