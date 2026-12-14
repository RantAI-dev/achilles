import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Transport, TransportRequest } from '../../../api/http';
import { resetAllStores } from '../../../store/resetRegistry';
import { OutgoingVoices } from '../OutgoingVoiceBubble';
import { sendVoice, useVoiceOutbox } from '../state/voiceOutbox';

const transport: Transport = {
  async request<T>(req: TransportRequest): Promise<T> {
    if (req.path === '/v1/blobs') return { blob: { id: 'v-1' }, upload: { method: 'PUT', url: 'up', headers: [] } } as T;
    return { blob: { id: 'v-1' } } as T;
  },
};
const deps = { transport, external: async () => new Response(null) };
const take = () => ({ file: new File(['x'], 'Voice message 0.05.m4a', { type: 'audio/mp4' }), url: 'blob:x', seconds: 5, peaks: [1] });

const Outbox = ({ scope, shown = false }: { scope: string; shown?: boolean }) => (
  <OutgoingVoices items={useVoiceOutbox(scope, () => shown)} />
);

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('voice outbox', () => {
  it('shows the message in its own room only, until the timeline has it', async () => {
    let sent: (ok: unknown) => void = () => {};
    const { rerender } = render(<Outbox scope="c1" />);
    act(() => sendVoice('c1', { take: take(), deps, keepFailed: false, send: () => new Promise((r) => (sent = r)) }));
    expect(screen.getByRole('group', { name: 'Voice message, 0:05' })).toBeTruthy();
    rerender(<Outbox scope="c2" />);
    expect(screen.queryByTestId('outgoing-voice')).toBeNull();
    rerender(<Outbox scope="c1" shown />);
    await waitFor(() => expect(screen.queryByTestId('outgoing-voice')).toBeNull());
    await act(async () => sent({ id: 'm-1' }));
  });

  it('keeps a thread reply the server refused, and does not upload it again on retry', async () => {
    const answers = [null, { id: 'm-1' }];
    const blobs: string[] = [];
    render(<Outbox scope="t1" />);
    const send = async (blobId: string) => {
      blobs.push(blobId);
      return answers.shift();
    };
    act(() => sendVoice('t1', { take: take(), deps, keepFailed: true, send }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByTestId('outgoing-voice')).toBeNull());
    expect(blobs).toEqual(['v-1', 'v-1']);
  });

  it('sends nothing for the next person after a logout', async () => {
    const sends: string[] = [];
    act(() => sendVoice('c1', { take: take(), deps, keepFailed: false, send: async (id) => sends.push(id) }));
    act(() => resetAllStores());
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(sends).toEqual([]);
  });
});
