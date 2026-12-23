// Large uploads through the Drive screen on the demo door: the row, leaving for another module,
// a reload, sign-out and closing the tab.
import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAbortError } from '../../../../api/clients/blobs';
import { ApiError } from '../../../../api/errors';
import { demoRuntime } from '../../../../api/demoRuntime';
import type { FetchLike } from '../../../../api/http';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import { resetAllStores } from '../../../../store/resetRegistry';
import { dropDriveUploads, setDriveUploadClock } from '../../uploads/driveUploadStore';
import { abortableDelay } from '../../uploads/thumbnailRetry';
import { bigFile, LIMITS, MIB } from '../../uploads/__tests__/multipartHarness';
import { DriveUploadsPanel } from '../DriveUploadsPanel';
import type { UploadItem } from '../../uploads/useDriveUploads';
import {
  driveRuntime,
  mountDrive,
  navigateToEntity,
  PersonaSwitcher,
  resetDemo,
  type RecordedRequest,
} from './demoDriveHarness';

// Each test hashes a 17 MiB file through the whole screen; a loaded runner passes the 5 s default.
setDefaultTimeout(20_000);

afterEach(() => {
  cleanup();
  setDriveUploadClock(undefined);
  resetAllStores();
  resetDemo();
});

/** Every wait of an upload a hundred times shorter. */
const fastClock = { now: () => Date.now(), sleep: (ms: number, signal: AbortSignal) => abortableDelay(ms / 100, signal) };

/** A demo runtime whose PUT of part 3 waits for `release`. */
function gatedRuntime(recorded: RecordedRequest[]) {
  const base = driveRuntime(recorded);
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const state = { held: 0, aborted: 0, puts: [] as number[] };
  const external: FetchLike = async (url, init) => {
    const partNumber = Number(/demo-parts\/[^/]+\/(\d+)/.exec(url)?.[1]);
    if (partNumber) state.puts.push(partNumber);
    if (partNumber === 3) {
      state.held += 1;
      await new Promise<void>((resolve, reject) => {
        void gate.then(resolve);
        init?.signal?.addEventListener('abort', () => {
          state.aborted += 1;
          reject(createAbortError());
        });
      });
    }
    return demoRuntime!.fetch(url, init);
  };
  const runtime: RuntimeHandle = { ...base, router: { ...base.router, external: () => external } };
  return { runtime, state, release: () => open() };
}

const mount = (runtime: RuntimeHandle) =>
  mountDrive(runtime, { uploadLimits: LIMITS, extra: <PersonaSwitcher /> });

async function choose(input: Element, file: File): Promise<void> {
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
}

async function upload(file: File): Promise<void> {
  await screen.findByRole('table');
  await userEvent.click(screen.getByRole('button', { name: /^New$/ }));
  await screen.findByRole('menuitem', { name: 'Upload files' });
  await choose(document.querySelector('input[type="file"]')!, file);
}

const uploadsPanel = () => screen.getByRole('list', { name: 'Uploads' });
const attaches = (recorded: RecordedRequest[]) =>
  recorded.filter((r) => r.method === 'POST' && r.path === '/v1/workspace/files').length;
const storedRecords = () =>
  Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)).filter((key) =>
    key?.startsWith('achilles:drive-upload:')
  );
/** What the browser is told when the tab closes: true asks the person first. */
function closingAsks(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('a large upload in the Drive', () => {
  it('shows bytes and percent, and announces the state without them', async () => {
    setDriveUploadClock(fastClock);
    const { runtime, state, release } = gatedRuntime([]);
    mount(runtime);
    await upload(bigFile('town-hall.mp4'));
    await waitFor(() => expect(state.held).toBe(1));

    const panel = uploadsPanel();
    await waitFor(() => expect(within(panel).getByText('16 MB of 17 MB')).toBeTruthy());
    const bar = within(panel).getByRole('progressbar', { name: 'Uploading town-hall.mp4' });
    expect(bar.getAttribute('aria-valuenow')).toBe('94');
    const announced = panel.querySelector('[aria-live="polite"]')!;
    expect(announced.textContent).toBe('Uploading…');
    expect(closingAsks()).toBe(true);

    release();
    await within(panel).findByText('Added to Drive');
    expect(closingAsks()).toBe(false);
    await waitFor(() => expect(within(screen.getByRole('table')).getByText('town-hall.mp4')).toBeTruthy());
  });

  it('a live message ends the check when no wait runs out', async () => {
    setDriveUploadClock({ now: () => Date.now(), sleep: (_ms, signal) => abortableDelay(600_000, signal) });
    const recorded: RecordedRequest[] = [];
    mount({ ...driveRuntime(recorded), ws: demoRuntime!.ws });
    await upload(bigFile('town-hall.mp4'));
    await screen.findByText('Checking the file');
    // The tab may close now: the server has the whole file.
    expect(closingAsks()).toBe(false);
    await screen.findByText('Added to Drive', {}, { timeout: 4000 });
    expect(attaches(recorded)).toBe(1);
  });

  it('opening_chat_keeps_a_large_upload_going', async () => {
    setDriveUploadClock(fastClock);
    const recorded: RecordedRequest[] = [];
    const { runtime, state, release } = gatedRuntime(recorded);
    mount(runtime);
    await upload(bigFile('town-hall.mp4'));
    await waitFor(() => expect(state.held).toBe(1));

    act(() => navigateToEntity!('chat'));
    await waitFor(() => expect(screen.queryAllByRole('list', { name: 'Uploads' }).length).toBe(0));
    expect(state.aborted).toBe(0);
    act(() => navigateToEntity!('workspace'));
    await screen.findByRole('progressbar', { name: 'Uploading town-hall.mp4' });

    act(() => navigateToEntity!('chat'));
    release();
    // Attached with no Drive on screen.
    await waitFor(() => expect(attaches(recorded)).toBe(1), { timeout: 4000 });
    act(() => navigateToEntity!('workspace'));
    await screen.findByText('Added to Drive');
    await waitFor(() => expect(within(screen.getByRole('table')).getByText('town-hall.mp4')).toBeTruthy());
  });

  it('a dismissed storage banner stays dismissed after leaving the Drive', async () => {
    const full = driveRuntime([], (req, body) => {
      if (req.method === 'POST' && req.path === '/v1/workspace/uploads/multipart') {
        throw new ApiError({ status: 409, code: 'workspace_storage_limit_reached', message: 'full' });
      }
      return body;
    });
    mount(full);
    // Only a large upload's row is still there on coming back.
    await upload(bigFile('minutes.zip'));
    await userEvent.click(await screen.findByRole('button', { name: 'Dismiss storage limit message' }));

    act(() => navigateToEntity!('chat'));
    act(() => navigateToEntity!('workspace'));
    await screen.findByRole('button', { name: 'Dismiss upload of minutes.zip' });
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  it('sign_out_clears_the_resume_state_and_stops_the_upload', async () => {
    setDriveUploadClock(fastClock);
    const recorded: RecordedRequest[] = [];
    const { runtime, state } = gatedRuntime(recorded);
    mount(runtime);
    await upload(bigFile('town-hall.mp4'));
    await waitFor(() => expect(state.held).toBe(1));
    expect(storedRecords()).toHaveLength(1);

    // What sign-out runs.
    act(() => resetAllStores());
    expect(storedRecords()).toHaveLength(0);
    expect(state.aborted).toBe(1);
    expect(closingAsks()).toBe(false);
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'DELETE' && r.path.startsWith('/v1/blobs/multipart/'))).toBe(true)
    );
  });

  it('after a reload asks for the same file, keeps focus in the row and sends what is missing', async () => {
    setDriveUploadClock(fastClock);
    const first = gatedRuntime([]);
    const view = mount(first.runtime);
    await upload(bigFile('town-hall.mp4'));
    await waitFor(() => expect(first.state.held).toBe(1));
    // The page goes: the screen first, or it would start a new queue at once.
    view.unmount();
    dropDriveUploads();

    const second = gatedRuntime([]);
    second.release();
    mount(second.runtime);
    await screen.findByText('Interrupted. Choose the same file to go on');
    const button = screen.getByRole('button', { name: 'Choose file to resume town-hall.mp4' });
    const row = button.closest('li')!;
    const input = row.querySelector('input[type="file"]')!;
    expect(within(row).getByText('16 MB of 17 MB')).toBeTruthy();
    act(() => button.focus());

    await choose(input, bigFile('minutes.mp4'));
    expect(await within(row).findByText('This is not the same file')).toBeTruthy();
    expect(second.state.puts).toEqual([]);

    await choose(input, bigFile('town-hall.mp4'));
    await within(row).findByText('Added to Drive', {}, { timeout: 4000 });
    expect(second.state.puts).toEqual([3]);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Dismiss upload of town-hall.mp4');
  });
});

describe('the rows of a large upload', () => {
  const item: UploadItem = {
    id: 'u1',
    name: 'town-hall.mp4',
    status: 'uploading',
    step: 'uploading',
    progress: 0.12,
    error: null,
    retryable: true,
    spaceId: null,
    assetId: null,
    large: true,
    sizeBytes: 1024 * MIB,
    sentBytes: 120 * MIB,
  };
  const panel = (patch: Partial<UploadItem>) => (
    <DriveUploadsPanel uploads={[{ ...item, ...patch }]} onCancel={() => {}} onRetry={() => {}} onDismiss={() => {}} />
  );
  const announced = () => document.querySelector('[aria-live="polite"]')!.textContent;

  it('says each state in words, with the bytes outside what is announced', () => {
    const view = render(panel({}));
    expect(screen.getByText('120 MB of 1 GB')).toBeTruthy();
    expect(announced()).toBe('Uploading…');
    view.rerender(panel({ sentBytes: 121 * MIB }));
    expect(announced()).toBe('Uploading…');
    view.rerender(panel({ waiting: true }));
    expect(announced()).toBe('Waiting for connection');
    view.rerender(panel({ status: 'checking' }));
    expect(announced()).toBe('Checking the file');
    view.rerender(panel({ status: 'checking', cancelPending: true }));
    expect(announced()).toBe('Cancelling…');
    expect(screen.queryAllByRole('button').length).toBe(0);
    view.rerender(panel({ status: 'expired', message: 'This upload expired. Start it again' }));
    expect(announced()).toBe('This upload expired. Start it again');
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Dismiss']);
  });

  it('moves focus to a button the row still has', () => {
    const view = render(panel({ status: 'interrupted' }));
    // Left on purpose, by a click elsewhere: a later state must not pull it back.
    act(() => screen.getByRole('button', { name: 'Cancel upload of town-hall.mp4' }).focus());
    act(() => (document.activeElement as HTMLElement).blur());
    view.rerender(panel({ status: 'checking' }));
    expect(document.activeElement === document.body).toBe(true);

    view.rerender(panel({ status: 'interrupted' }));
    act(() => screen.getByRole('button', { name: 'Choose file to resume town-hall.mp4' }).focus());
    view.rerender(panel({ status: 'hashing' }));
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Cancel upload of town-hall.mp4');
    // No button while cancelling: the row holds the focus, and hands it to Dismiss.
    const row = document.querySelector('[data-upload-id]');
    view.rerender(panel({ status: 'checking', cancelPending: true }));
    expect(document.activeElement === row).toBe(true);
    view.rerender(panel({ status: 'cancelled' }));
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Dismiss upload of town-hall.mp4');

    // A row that was left while cancelling is not pulled back to.
    view.rerender(panel({ status: 'hashing' }));
    view.rerender(panel({ status: 'checking', cancelPending: true }));
    act(() => (document.activeElement as HTMLElement).blur());
    view.rerender(panel({ status: 'cancelled' }));
    expect(document.activeElement === document.body).toBe(true);
  });
});
