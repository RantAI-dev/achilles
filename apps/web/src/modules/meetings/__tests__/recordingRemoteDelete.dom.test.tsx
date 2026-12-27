import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import { ApiError } from '../../../api/errors';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingRecordingsPanel } from '../MeetingRecordingsPanel';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import {
  MEETING_ID,
  StageBox,
  T1,
  createFakeRuntime,
  createFakeServer,
  findVideo,
  makeRecording,
  renderWithProviders,
  rowContaining,
  type FakeRecordingServer,
  type ToastCall,
} from './recordingListPlayerHarness';
import { ALEX_ID, setupMeetingPageEnvironment, teardownMeetingPageEnvironment } from './meetingPageHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

function deletedFrame(meetingId: string, recordingId: string) {
  return {
    type: 'event',
    event: {
      id: `ev-del-${recordingId}-${Math.random()}`,
      type: 'meeting.recording_deleted',
      occurredAt: T1,
      tenantId: 'org-1',
      data: { meetingId, recordingId },
    },
  };
}

function deletedToasts(toasts: ToastCall[]): ToastCall[] {
  return toasts.filter((t) => t.title === 'Recording deleted');
}

interface LivePanel {
  view: ReturnType<typeof render>;
  qc: QueryClient;
  toasts: ToastCall[];
  tree: (meetingId: string) => React.ReactNode;
}

function renderLivePanel(server: FakeRecordingServer, fakeWs: ReturnType<typeof createFakeBrowserWs>, isHost = false): LivePanel {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toasts: ToastCall[] = [];
  const runtime: RuntimeHandle = createFakeRuntime(server, fakeWs.ws);
  const tree = (meetingId: string) => (
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <StageBox>
            <MeetingRosterSync />
            <MeetingRecordingsPanel
              meetingId={meetingId}
              isHost={isHost}
              viewerZone="UTC"
              showToast={(t, d, tone) => toasts.push({ title: t, description: d, tone })}
            />
          </StageBox>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(tree(MEETING_ID));
  return { view, qc, toasts, tree };
}

async function invalidateRecordings(qc: QueryClient) {
  await act(async () => {
    await qc.invalidateQueries({ predicate: (q) => q.queryKey.includes('recordings') });
  });
}

describe('confirmed remote delete closes the player even when the refetch fails', () => {
  it('Door 2: a recording_deleted frame closes the player and shows the inline notice despite a 503 refetch', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-kept-503' }),
        makeRecording({ id: 'rec-playing-503', durationSeconds: 61, createdAt: '2026-12-14T16:00:00.000Z', updatedAt: '2026-12-14T16:00:00.000Z' }),
      ],
      10
    );
    const { view, qc, toasts } = renderLivePanel(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));
    await user.click(within(rowContaining(/1:01/)).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-playing-503-'));

    // The list refetch now fails, so the query is in its error state while the player is open.
    server.failList = true;
    await invalidateRecordings(qc);
    expect(await screen.findByText('Could not load recordings.')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();

    server.recordings = server.recordings.filter((r) => r.id !== 'rec-playing-503');
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-playing-503'));
      await tick();
    });

    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(deletedToasts(toasts)).toHaveLength(1);
    const notice = screen.getByRole('status');
    expect(notice.textContent).toContain('Recording deleted');
  }, 20000);
});

describe('pagination never infers a deletion', () => {
  it('Door 1: a newer recording pushing the playing one off page 1 keeps the player open with no notice', async () => {
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-playing-page' }),
        makeRecording({ id: 'rec-older-page', durationSeconds: 61, createdAt: '2026-12-13T15:00:00.000Z', updatedAt: '2026-12-13T15:00:00.000Z' }),
      ],
      1
    );
    const { view, qc, toasts } = renderWithProviders({ server });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-playing-page-'));

    // A newer recording lands at the top; page 1 now holds only it, and the playing
    // recording sits on an unloaded page while still existing on the server.
    server.recordings.unshift(
      makeRecording({ id: 'rec-newer-page', durationSeconds: 122, createdAt: '2026-12-15T15:00:00.000Z', updatedAt: '2026-12-15T15:00:00.000Z' })
    );
    await invalidateRecordings(qc);
    await waitFor(() => expect(view.container.querySelector('li')?.textContent).toContain('2:02'));
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
    // Behind the modal player the Load more button is inert to role queries; read the DOM.
    expect(view.container.textContent).toContain('Load more');
    await act(async () => {
      await tick();
    });

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(deletedToasts(toasts)).toHaveLength(0);
    expectAbsent(screen.queryByRole('status'));
  }, 20000);
});

describe('remote close restores focus inside the panel', () => {
  it('focuses another recording Play button when one survives the remote delete', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-focus-a' }),
        makeRecording({ id: 'rec-focus-b', durationSeconds: 61, createdAt: '2026-12-14T16:00:00.000Z', updatedAt: '2026-12-14T16:00:00.000Z' }),
      ],
      10
    );
    const { view } = renderLivePanel(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));
    const survivingPlay = within(rowContaining(/1:01/)).getByRole('button', { name: 'Play' });
    await user.click(within(rowContaining(/42:04/)).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-focus-a-'));

    server.recordings = server.recordings.filter((r) => r.id !== 'rec-focus-a');
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-focus-a'));
      await tick();
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    await waitFor(() => expect(document.activeElement === survivingPlay).toBe(true));
  }, 20000);

  it('focuses the panel fallback, not document.body, when the deleted recording was the only one', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-focus-only' })], 10);
    const { view } = renderLivePanel(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-focus-only-'));

    server.recordings = [];
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-focus-only'));
      await tick();
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(await screen.findByText('No recordings yet.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement !== document.body).toBe(true));
    expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
  }, 20000);
});

describe('inline remote-delete notice inside the panel', () => {
  it('shows on remote delete, clears on opening another recording, and clears on switching meetings; never on local delete', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-note-a' }),
        makeRecording({ id: 'rec-note-b', durationSeconds: 61, createdAt: '2026-12-14T16:00:00.000Z', updatedAt: '2026-12-14T16:00:00.000Z' }),
      ],
      10
    );
    const { view, toasts, tree } = renderLivePanel(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));

    await user.click(within(rowContaining(/42:04/)).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    server.recordings = server.recordings.filter((r) => r.id !== 'rec-note-a');
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-note-a'));
      await tick();
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    const notice = screen.getByRole('status');
    expect(notice.getAttribute('aria-live')).toBe('polite');
    expect(notice.textContent).toContain('Recording deleted');
    expect(deletedToasts(toasts)).toHaveLength(1);

    // Opening another recording clears the notice.
    await user.click(within(rowContaining(/1:01/)).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    expectAbsent(screen.queryByRole('status'));

    // Close it, play it again, delete it remotely: the notice returns, then a meeting switch clears it.
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    await user.click(within(rowContaining(/1:01/)).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    server.recordings = server.recordings.filter((r) => r.id !== 'rec-note-b');
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-note-b'));
      await tick();
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(screen.getByRole('status')).toBeTruthy();

    await act(async () => {
      view.rerender(tree('meeting-other'));
      await tick();
    });
    expectAbsent(screen.queryByRole('status'));
  }, 25000);

  it('does not show the inline notice or the deleted toast on a local host delete of the playing recording', async () => {
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-local-del' }),
        makeRecording({ id: 'rec-local-kept', durationSeconds: 61, createdAt: '2026-12-14T16:00:00.000Z', updatedAt: '2026-12-14T16:00:00.000Z' }),
      ],
      10
    );
    const { toasts } = renderWithProviders({ server, isHost: true });
    const user = userEvent.setup();
    await screen.findByText(/42:04/);
    const playingRow = rowContaining(/42:04/);
    await user.click(within(playingRow).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    // The row sits inert behind the modal player; dispatch the click directly.
    fireEvent.click(within(playingRow).getByRole('button', { name: 'Delete', hidden: true }));
    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs.find((d) => d.textContent?.includes('Delete recording?'));
    if (!confirm) throw new Error('confirm dialog not found');
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(server.deleteCalls).toContain('rec-local-del');
    expect(deletedToasts(toasts)).toHaveLength(0);
    expectAbsent(screen.queryByRole('status'));
  }, 20000);
});

describe('non-deletion edge cases stay accurate', () => {
  it('keeps the player open with an error instead of "Recording deleted" when download returns 404 while listed', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-404-listed' })], 10);
    server.failNextInline404 = true;
    const { toasts } = renderWithProviders({ server });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy());
    expect(deletedToasts(toasts)).toHaveLength(0);
    expectAbsent(screen.queryByRole('status'));
  }, 20000);

  it('closes playback on meeting switch without requesting the old recording under the new meeting', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-switch-a' })], 10);
    const { view, toasts, tree } = renderLivePanel(server, fakeWs);
    await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    await act(async () => {
      view.rerender(tree('meeting-other'));
      await tick();
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(server.downloadMeetingIds.filter((id) => id === 'meeting-other')).toHaveLength(0);
    expect(deletedToasts(toasts)).toHaveLength(0);
    expectAbsent(screen.queryByRole('status'));
  }, 20000);

  it('surfaces the remote-delete notice and closes confirm dialog when a frame arrives during a failing local delete', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-race-del' })], 10);
    let releaseDelete!: () => void;
    server.heldDeleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    server.failNextDelete = true;
    const { toasts } = renderLivePanel(server, fakeWs, true);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await screen.findByText(/42:04/);
    const playingRow = rowContaining(/42:04/);
    await user.click(within(playingRow).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    fireEvent.click(within(playingRow).getByRole('button', { name: 'Delete', hidden: true }));
    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs.find((d) => d.textContent?.includes('Delete recording?'));
    if (!confirm) throw new Error('confirm dialog not found');
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(server.deleteCalls).toContain('rec-race-del'));

    // Remote delete lands while our local DELETE is in flight, then our local DELETE fails.
    server.recordings = [];
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-race-del'));
      await tick();
    });
    await act(async () => {
      releaseDelete();
      await tick();
    });

    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expect(screen.getByRole('status').textContent).toContain('Recording deleted');
    expect(deletedToasts(toasts)).toHaveLength(1);
    expect(toasts.filter((t) => t.title === 'Delete failed')).toHaveLength(0);
  }, 20000);

  it('shows no stale remote-delete notice or toast if the user switched meetings before the local delete failed', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-switch-race' })], 10);
    let releaseDelete!: () => void;
    server.heldDeleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    server.failNextDelete = true;
    const { view, toasts, tree } = renderLivePanel(server, fakeWs, true);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await screen.findByText(/42:04/);
    const playingRow = rowContaining(/42:04/);
    await user.click(within(playingRow).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    fireEvent.click(within(playingRow).getByRole('button', { name: 'Delete', hidden: true }));
    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs.find((d) => d.textContent?.includes('Delete recording?'));
    if (!confirm) throw new Error('confirm dialog not found');
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(server.deleteCalls).toContain('rec-switch-race'));

    server.recordings = [];
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-switch-race'));
      await tick();
    });
    await act(async () => {
      view.rerender(tree('meeting-other'));
      await tick();
    });
    await act(async () => {
      releaseDelete();
      await tick();
    });

    await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0));
    expectAbsent(screen.queryByRole('status'));
    expect(deletedToasts(toasts)).toHaveLength(0);
    expect(toasts.filter((t) => t.title === 'Delete failed')).toHaveLength(0);
  }, 20000);

  it('emits no stale remote-delete toast if the panel unmounts before the local delete fails', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-unmount-race' })], 10);
    let releaseDelete!: () => void;
    server.heldDeleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    server.failNextDelete = true;
    const { view, toasts } = renderLivePanel(server, fakeWs, true);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await screen.findByText(/42:04/);
    const playingRow = rowContaining(/42:04/);
    await user.click(within(playingRow).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    fireEvent.click(within(playingRow).getByRole('button', { name: 'Delete', hidden: true }));
    const dialogs = await screen.findAllByRole('dialog');
    const confirm = dialogs.find((d) => d.textContent?.includes('Delete recording?'));
    if (!confirm) throw new Error('confirm dialog not found');
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(server.deleteCalls).toContain('rec-unmount-race'));

    server.recordings = [];
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-unmount-race'));
      await tick();
    });
    view.unmount();
    await act(async () => {
      releaseDelete();
      await tick();
    });

    expect(deletedToasts(toasts)).toHaveLength(0);
    expect(toasts.filter((t) => t.title === 'Delete failed')).toHaveLength(0);
  }, 20000);
});

function changedFrame(recordingId: string, isDeletable: boolean, updatedAt: string) {
  return {
    type: 'event',
    event: {
      id: `ev-changed-${recordingId}-${updatedAt}`,
      type: 'meeting.recording_changed',
      occurredAt: updatedAt,
      tenantId: 'org-1',
      data: {
        meetingId: MEETING_ID,
        recordingId,
        sessionNumber: 1,
        status: 'processing',
        isDeletable,
        startedBy: ALEX_ID,
        startedAt: T1,
        endedAt: T1,
        endReason: 'host_stopped',
        updatedAt,
      },
    },
  };
}

describe('the delete confirmation follows the row it was opened for', () => {
  const processing = { status: 'processing', durationSeconds: null, sizeBytes: null, isDeletable: true } as const;

  async function openConfirm() {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-confirm', ...processing })], 10);
    const panel = renderLivePanel(server, fakeWs, true);
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    const receive = async (frame: unknown) => {
      await act(async () => {
        socket.receive(frame);
        await tick();
      });
    };
    return { ...panel, server, user, dialog, receive };
  }

  function expectFocusInPanel(view: LivePanel['view']) {
    const stage = view.container.querySelector('[data-stage-box]')!;
    expect(document.activeElement !== document.body && stage.contains(document.activeElement)).toBe(true);
  }

  it('closes when a frame says the recording is no longer deletable, and sends nothing', async () => {
    const { view, server, receive } = await openConfirm();
    server.heldListGate = new Promise<void>(() => {});

    await receive(changedFrame('rec-confirm', false, '2026-12-14T15:01:00.000Z'));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    await waitFor(() => expectFocusInPanel(view));

    // Deletable again: the closed dialog does not come back on its own.
    await receive(changedFrame('rec-confirm', true, '2026-12-14T15:02:00.000Z'));
    expect(await screen.findByRole('button', { name: 'Delete' })).toBeTruthy();
    expectAbsent(screen.queryByRole('dialog'));
    expect(server.deleteCalls).toEqual([]);
  }, 20000);

  it('closes when the recording leaves the list, and sends nothing', async () => {
    const { qc, server } = await openConfirm();

    server.recordings = [];
    await invalidateRecordings(qc);

    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(server.deleteCalls).toEqual([]);
  }, 20000);

  it('closes and refetches the list when the server answers the delete with 409', async () => {
    const { server, user, dialog, toasts } = await openConfirm();
    server.nextDeleteError = new ApiError({ status: 409, code: 'conflict', message: 'Refused.' });
    const listCallsBefore = server.listCalls;

    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    await waitFor(() => expect(server.listCalls).toBeGreaterThan(listCallsBefore));
    expect(server.deleteCalls).toEqual(['rec-confirm']);
    expect(toasts.map((t) => t.title)).toEqual(['Delete failed']);
  }, 20000);

  it('stays open for a retry when the delete fails for another reason', async () => {
    const { server, user, dialog, toasts } = await openConfirm();
    server.failNextDelete = true;

    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(toasts.map((t) => t.title)).toEqual(['Delete failed']));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })).toBeTruthy();
  }, 20000);
});
