import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetAllStores } from '../../../store/resetRegistry';
import { Toaster } from 'sonner';
import { ApiError } from '../../../api/errors';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsTransport } from '../../../api/ws';
import { Composer } from '../Composer';
import { createChatSync } from '../state/chatSync';
import { chatNav, resetChatNav } from '../state/chatNav';
import type { MessageLog } from '../state/messageLog';
import { asPhone } from './asPhone';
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
  act(() => resetChatNav());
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
    // A boolean, not the element: a failing `toBeNull` prints the whole tree and runs past the timeout.
    await waitFor(() => expect(screen.queryByTestId('outgoing-voice') === null).toBe(true));
  });

  it('slides left to cancel and up to go on hands free', async () => {
    mount();
    fireEvent.pointerDown(mic(), AT);
    await screen.findByText('Slide to cancel');
    fireEvent.pointerMove(mic(), { ...AT, clientX: 180 });
    expect(track.live).toBe(false);
    expectAbsent(screen.queryByText('Slide to cancel'));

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
    expectAbsent(screen.queryByRole('alert'));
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

describe('a recording and the pages over its room on a phone', () => {
  let restore = () => {};
  beforeEach(() => {
    restore = asPhone();
  });
  afterEach(() => restore());

  it.each([
    ['the details', () => chatNav.setGroupInfoOpen(true)],
    ['the pinned messages', () => chatNav.setPinsOpen(true)],
    ['a thread', () => chatNav.setOpenThread('r1')],
  ])('stops into review, keeping the take, when %s cover the room', async (_, cover) => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    await screen.findByRole('button', { name: 'Stop and listen' });
    act(() => cover());
    await screen.findByRole('group', { name: 'Voice message, not sent yet' });
    expect(track.live).toBe(false);
    expect(sends).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Send voice message' }));
    await waitFor(() => expect(sends).toHaveLength(1));
  });

  it('leaves a recording alone when nothing covers the room', async () => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    await screen.findByRole('button', { name: 'Stop and listen' });
    await wait(50);
    expect(track.live).toBe(true);
  });
});

describe('where focus goes when the recording controls leave', () => {
  it('moves to the microphone after Delete recording', async () => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    const trash = await screen.findByRole('button', { name: 'Delete recording' });
    trash.focus();
    fireEvent.click(trash);
    expect(document.activeElement).toBe(mic());
  });

  it('moves to the player after Stop and listen', async () => {
    mount();
    fireEvent.click(mic(), { detail: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and listen' }));
    await screen.findByRole('group', { name: 'Voice message, not sent yet' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Play' })));
  });
});

describe('leaving the room with a take', () => {
  it('says "Recording deleted", as every other way of deleting it does', async () => {
    const { open } = mount();
    render(<Toaster />);
    fireEvent.click(mic(), { detail: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and listen' }));
    await screen.findByRole('group', { name: 'Voice message, not sent yet' });
    open('c2');
    expect(await screen.findByText('Recording deleted')).toBeTruthy();
  });
});

describe('a voice reply in a thread', () => {
  const ws: WsTransport = {
    connect() {},
    disconnect() {},
    send() {},
    onFrame: () => () => {},
    onResync: () => () => {},
    state: () => 'idle',
  };

  it('goes through the real send, and a refusal leaves one Try again that sends it once', async () => {
    const qc = new QueryClient();
    const posts: unknown[] = [];
    let answer: 'refuse' | 'accept' = 'refuse';
    const chat: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        // Only the sends count; the catch-up read after a send is not part of this story.
        if (req.method !== 'POST') throw new ApiError({ status: 404, code: 'not_found', message: 'unused' });
        posts.push(req.body);
        if (answer === 'refuse') throw new ApiError({ status: 403, code: 'permission_denied', message: 'no' });
        return {
          id: 'm-1', conversationId: 'c1', seq: 1, senderId: 'me', kind: 'text', body: '',
          attachments: [{ blobId: 'v-1', filename: 'Voice message 0.01.m4a', contentType: 'audio/mp4', sizeBytes: 1 }],
          createdAt: '2026-12-04T08:30:00.000Z', threadRootId: 'r1', replyCount: 0, lastReplyAt: null, reactions: [],
          pinnedAt: null, pinnedBy: null, mentionUserIds: [], hasMentionAll: false, buzzedAt: null, rev: 0,
        } as unknown as T;
      },
    };
    const sync = createChatSync({ transport: chat, ws, queryClient: qc, epoch: 0, selfUserId: 'me', retryDelaysMs: [] });
    const scope = 'c1:thread:r1';
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <Outbox scope={scope} />
            <Composer
              conversation={{ id: 'c1', kind: 'channel', name: 'Room' } as never}
              threadRootId="r1"
              onSend={(body, ids, _mentions, reply) => sync.send('c1', body, ids, 'r1', undefined, reply)}
            />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    fireEvent.click(mic(), { detail: 0 });
    fireEvent.click(await screen.findByRole('button', { name: 'Send voice message' }));
    const again = await screen.findByRole('button', { name: 'Try again' });
    const log = () => qc.getQueryData<MessageLog>(chatKeys.messages(0, 'c1'));
    expect(posts).toEqual([{ body: '', attachmentIds: ['v-1'], threadRootId: 'r1' }]);
    // The room's timeline holds no failed copy with a Retry of its own.
    expect(log()?.pending).toEqual([]);

    answer = 'accept';
    fireEvent.click(again);
    // A boolean, not the element: a failing `toBeNull` prints the whole tree and runs past the timeout.
    await waitFor(() => expect(screen.queryByTestId('outgoing-voice') === null).toBe(true));
    expect(posts).toHaveLength(2);
    expect(log()?.pending).toEqual([]);
    expect(log()?.messages).toHaveLength(1);
  });
});
