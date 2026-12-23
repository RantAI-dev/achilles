// "Upload new version" when the file cannot be read once a file is chosen: its type is unknown then,
// so the person is asked before anything is sent.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { createFetchTransport } from '../../../../api/http';
import { newFile, type Person } from '../../../../demo/__tests__/fileVersionsHarness';
import {
  driveRuntime,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
  resetDemo,
  type RecordedRequest,
} from './demoDriveHarness';

const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
});
afterEach(() => {
  noMotion.remove();
  resetDemo();
});

const UNREAD = 'Could not read the file. Replace it anyway?';

/** The open file, with a new version chosen that the Drive could not check against it. */
async function chosenWithNoRead() {
  const fetch = demoRuntime!.fetch;
  const me: Person = { fetch, transport: createFetchTransport({ fetch, baseUrl: '' }) };
  const file = await newFile(me, { filename: 'notes.txt', text: 'first words', contentType: 'text/plain' });
  const recorded: RecordedRequest[] = [];
  let failing = false;
  const runtime = driveRuntime(recorded, (req, body) => {
    if (failing && req.method === 'GET' && req.path === `/v1/workspace/assets/${file.id}`) throw new Error('no answer');
    return body;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mountDrive(runtime, { extra: <PersonaSwitcher />, client });
  act(() => openWorkspaceAsset!(file.id));
  await screen.findByText('first words');
  await userEvent.click(await screen.findByRole('button', { name: 'Upload new version' }));
  // The read at the click has answered; the one after the file is chosen does not.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  failing = true;
  await userEvent.upload(screen.getByLabelText('New version file'), new File(['more words'], 'notes.txt', { type: 'text/plain' }));
  const question = await screen.findByRole('dialog', { name: UNREAD });
  const sent = () => recorded.some((req) => req.method === 'POST' && req.path.includes('/versions'));
  return { question, sent };
}

describe('a file that cannot be read once the new version is chosen', () => {
  it('asks before it uploads, and Cancel sends nothing', async () => {
    const { question, sent } = await chosenWithNoRead();
    expect(sent()).toBe(false);
    await userEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    expect(sent()).toBe(false);
  });

  it('uploads on Replace', async () => {
    const { question, sent } = await chosenWithNoRead();
    await userEvent.click(within(question).getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(sent()).toBe(true));
  });
});
