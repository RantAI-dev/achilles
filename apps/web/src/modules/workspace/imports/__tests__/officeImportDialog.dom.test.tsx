// The shared import dialog: one upload, one job, its polling, and what the person is told.
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { act, cleanup, screen, within } from '@testing-library/react';
import { toast } from 'sonner';
import { importErrorText } from '../importErrors';
import { OfficeImportRun } from '../officeImportRun';
import {
  ASSET_ID,
  BLOB_ID,
  FAKE_KIND,
  JOB_ID,
  MIB,
  dialogText,
  fileNamed,
  job,
  mountDialog,
  pick,
  press,
  refused,
  scriptedServer,
  settle,
  succeeded,
} from './importHarness';

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

/** What was said in a toast, by title. */
let said: unknown[] = [];
const toasts = { info: toast.info, error: toast.error };

beforeEach(() => {
  jest.useFakeTimers();
  said = [];
  const hear = ((message: unknown) => said.push(message)) as typeof toast.info;
  toast.info = hear;
  toast.error = hear;
});
afterEach(() => {
  cleanup();
  toast.info = toasts.info;
  toast.error = toasts.error;
  jest.useRealTimers();
});

const button = (name: string) => screen.getByRole('button', { name });

describe('importing a file', () => {
  it('uploads, starts without a title, polls, lists what was left out and offers Open', async () => {
    const dropped = [
      { feature: 'charts', count: 3 },
      { feature: 'footnotes', count: 1 },
      { feature: 'somethingNew', count: 2 },
    ];
    const server = scriptedServer({ read: [job(), succeeded({ dropped })] });
    const { opened, closed } = mountDialog(server, { spaceId: 'space-1' });

    await pick(fileNamed('Report.docx'));
    expect(server.starts().map((r) => r.body)).toEqual([{ blobId: BLOB_ID, format: 'docx', spaceId: 'space-1' }]);
    expect(dialogText()).toContain('Report.docx');
    await advance(1000);
    await advance(1000);

    const rows = within(screen.getByRole('list')).getAllByRole('listitem').map((li) => li.textContent);
    expect(rows).toEqual(['Charts3', 'Footnotes (moved to the end of the document)1', 'Other content2']);
    await press('Open');
    expect(opened).toEqual([ASSET_ID]);
    expect(closed).toHaveLength(1);
    // The source is never a file in Drive.
    expect(server.calls('POST', '/v1/workspace/files')).toHaveLength(0);
  });

  it('refuses a wrong ending and a too large file before any request', async () => {
    const server = scriptedServer();
    mountDialog(server);

    await pick(fileNamed('Report.doc'));
    expect(screen.getByRole('alert').textContent).toContain('.docx');
    await pick(fileNamed('Report.docx', 25 * MIB + 1));
    expect(screen.getByRole('alert').textContent).toContain('25 MB');
    expect(server.requests).toHaveLength(0);
    expect(server.puts).toHaveLength(0);
  });

  it('shows words for a failed job, never the server text', async () => {
    for (const code of ['invalid_request', 'payload_too_large', 'unsupported_media_type', 'internal']) {
      const error = { code, message: `raw server text for ${code}`, requestId: 'r1' };
      const server = scriptedServer({ read: [job({ status: 'failed', error })] });
      mountDialog(server);
      await pick(fileNamed('Report.docx'));
      await advance(1000);
      expect(screen.getByRole('alert').textContent).toBe(importErrorText(code));
      expect(dialogText()).not.toContain('raw server text');
      cleanup();
    }
  });

  it('shows words for a refused start and gives up the uploaded file', async () => {
    for (const [status, code] of [
      [400, 'invalid_request'],
      [403, 'permission_denied'],
      [404, 'not_found'],
      [409, 'workspace_storage_limit_reached'],
      [413, 'payload_too_large'],
      [415, 'unsupported_media_type'],
    ] as const) {
      const server = scriptedServer({ start: [refused(status, code)] });
      mountDialog(server);
      await pick(fileNamed('Report.docx'));
      expect(screen.getByRole('alert').textContent).toBe(importErrorText(code));
      expect(dialogText()).not.toContain('raw server text');
      expect(server.blobDeletes()).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Try again' }) === null).toBe(true);
      cleanup();
    }
  });

  it('recovers a lost start answer by sending the same body again', async () => {
    const server = scriptedServer({ start: [refused(0, 'unavailable'), job()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);

    expect(server.starts()).toHaveLength(2);
    expect(server.starts()[1].body).toEqual(server.starts()[0].body);
    expect(server.calls('POST', '/v1/workspace/uploads')).toHaveLength(1);
    expect(dialogText()).toContain('keeps running');
  });

  it('offers Try again on a busy server, with the same body and no second upload', async () => {
    const server = scriptedServer({ start: [refused(503, 'unavailable'), job()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    expect(screen.getByRole('alert').textContent).toBe(importErrorText('unavailable'));
    expect(server.blobDeletes()).toHaveLength(0);
    // The keyboard is left on the way forward, not on Close.
    expect(document.activeElement?.textContent).toBe('Try again');

    await press('Try again');
    expect(server.starts()).toHaveLength(2);
    expect(server.starts()[1].body).toEqual(server.starts()[0].body);
    expect(server.calls('POST', '/v1/workspace/uploads')).toHaveLength(1);
  });

  it('cancels a running job and stops polling', async () => {
    const server = scriptedServer();
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');

    expect(server.cancels()).toHaveLength(1);
    expect(dialogText()).toContain('cancelled');
    const reads = server.reads().length;
    await advance(30_000);
    expect(server.reads()).toHaveLength(reads);
  });

  it('shows the result when the job had finished before the cancel arrived', async () => {
    const server = scriptedServer({ cancel: [refused(409, 'conflict')], read: [succeeded()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');

    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
  });

  it('cancels during the upload: no job, and the upload is given back', async () => {
    const server = scriptedServer({ holdPut: true });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel upload');

    expect(server.starts()).toHaveLength(0);
    expect(server.blobDeletes()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeTruthy();
  });

  it('cancels a job whose start is still on its way', async () => {
    const server = scriptedServer({ holdStart: true });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');
    server.releaseStart();
    await settle();

    expect(server.cancels()).toHaveLength(1);
    expect(dialogText()).toContain('cancelled');
  });

  it('a dialog closed and reopened while a start is on its way leaves that import alone', async () => {
    const server = scriptedServer({ holdStart: true });
    const { reopen } = mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');
    await press('Close');
    reopen();
    await settle();

    expect(screen.getByRole('button', { name: 'Choose file' })).toBeTruthy();
    // The source belongs to the start on its way, and the cancel that was asked for still happens.
    expect(server.blobDeletes()).toHaveLength(0);
    server.releaseStart();
    await settle();
    expect(server.cancels()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeTruthy();
  });

  it('gives the upload back when a start fails after the dialog was closed', async () => {
    const server = scriptedServer({ holdStart: true, start: [refused(503, 'unavailable')] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Close');
    server.releaseStart();
    await settle();

    expect(server.blobDeletes()).toHaveLength(1);
  });

  it('polls once a second, then every three seconds after ten', async () => {
    const server = scriptedServer();
    mountDialog(server);
    await pick(fileNamed('Report.docx'));

    for (let i = 0; i < 10; i += 1) await advance(1000);
    expect(server.reads()).toHaveLength(10);
    for (let i = 0; i < 9; i += 1) await advance(1000);
    expect(server.reads()).toHaveLength(13);
  });

  it('stops polling on a finished job', async () => {
    const server = scriptedServer({ read: [succeeded()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);
    await advance(30_000);

    expect(server.reads()).toHaveLength(1);
  });

  it('keeps reading after a read that failed', async () => {
    const server = scriptedServer({ read: [refused(502, 'upstream_failed'), succeeded()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);
    expect(dialogText()).toContain('Still trying');
    await advance(1000);

    expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
  });

  it('stops polling on close, leaves the job running and says so', async () => {
    const server = scriptedServer();
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);
    await press('Close');
    await advance(30_000);

    expect(server.reads()).toHaveLength(1);
    expect(server.cancels()).toHaveLength(0);
    expect(said).toEqual(['The import is still running']);
  });

  it('gives up a read still on its way when the dialog closes', async () => {
    const server = scriptedServer({ holdRead: true });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);
    await press('Close');

    expect(server.aborted).toEqual([`GET /v1/office/imports/${JOB_ID}`]);
  });
});

describe('a cancel that does not go through', () => {
  it('says the import is still running when it fails after the dialog was closed', async () => {
    const server = scriptedServer({ holdCancel: true, cancel: [refused(503, 'unavailable')] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');
    await press('Close');
    expect(said).toEqual([]);
    server.releaseCancel();
    await settle();

    expect(said).toEqual(['The import is still running']);
  });

  it('says so too when the cancel was asked for before the start had answered', async () => {
    const server = scriptedServer({ holdStart: true, cancel: [refused(503, 'unavailable')] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');
    await press('Close');
    server.releaseStart();
    await settle();

    expect(server.cancels()).toHaveLength(1);
    expect(said).toEqual(['The import is still running']);
  });

  it('stays silent when the cancel succeeds after the dialog was closed', async () => {
    const server = scriptedServer({ holdCancel: true });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');
    await press('Close');
    server.releaseCancel();
    await settle();

    expect(said).toEqual([]);
  });

  it('reads the job before it says anything about a cancel whose answer was lost', async () => {
    for (const [refusal, read, toldAs] of [
      [refused(0, 'unavailable'), job({ status: 'cancelled' }), []],
      [refused(502, 'upstream_failed'), job(), ['The import is still running']],
      [refused(0, 'unavailable'), refused(0, 'unavailable'), ['The import may not have been cancelled']],
      // Refused as finished, and unreadable: nothing is known that could be said.
      [refused(409, 'conflict'), refused(0, 'unavailable'), []],
    ] as const) {
      said = [];
      const server = scriptedServer({ holdCancel: true, cancel: [refusal], read: [read] });
      mountDialog(server);
      await pick(fileNamed('Report.docx'));
      await press('Cancel import');
      await press('Close');
      said = [];
      server.releaseCancel();
      await settle();

      expect(server.reads()).toHaveLength(1);
      expect(said).toEqual([...toldAs]);
      cleanup();
    }
  });

  it('frees Cancel again when it answers 409 and the job still reads as running', async () => {
    const server = scriptedServer({ cancel: [refused(409, 'conflict')], read: [job()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Cancel import');

    expect(screen.getByRole('alert').textContent).toContain('could not be cancelled');
    expect(button('Cancel import').getAttribute('aria-disabled')).not.toBe('true');
    expect(button('Cancel import').hasAttribute('disabled')).toBe(false);
    await press('Close');
    expect(said).toEqual(['The import is still running']);
  });

  it('keeps the keyboard on Cancel while the cancel is on its way, and sends it once', async () => {
    const server = scriptedServer({ holdCancel: true });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    button('Cancel import').focus();
    await press('Cancel import');

    // A `disabled` button loses the focus in a browser; `aria-disabled` keeps it.
    expect(button('Cancel import').hasAttribute('disabled')).toBe(false);
    expect(button('Cancel import').getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement === button('Cancel import')).toBe(true);
    await press('Cancel import');
    expect(server.cancels()).toHaveLength(1);
  });
});

describe('what a start that did not go through leaves behind', () => {
  it('never deletes an upload that answered conflict: a job holds it', async () => {
    const server = scriptedServer({ start: [refused(409, 'conflict')] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Choose another file');
    await press('Cancel');

    expect(server.blobDeletes()).toHaveLength(0);
  });

  it('waits as long as the server asked before Try again works', async () => {
    for (const [status, code] of [
      [503, 'unavailable'],
      [429, 'rate_limited'],
    ] as const) {
      const server = scriptedServer({ start: [refused(status, code, 10), job()] });
      mountDialog(server);
      await pick(fileNamed('Report.docx'));
      expect(button('Try again').getAttribute('aria-disabled')).toBe('true');
      await press('Try again');
      await advance(9000);
      expect(button('Try again').getAttribute('aria-disabled')).toBe('true');
      expect(server.starts()).toHaveLength(1);

      await advance(1000);
      expect(button('Try again').getAttribute('aria-disabled')).not.toBe('true');
      await press('Try again');
      expect(server.starts()).toHaveLength(2);
      cleanup();
    }
  });

  it('waits an hour at most, however long the server asked for', async () => {
    const server = scriptedServer({ start: [refused(503, 'unavailable', 3_000_000), job()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);
    expect(button('Try again').getAttribute('aria-disabled')).toBe('true');

    await advance(3_600_000);
    expect(button('Try again').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('keeps the same hour at most between two reads of the job', async () => {
    const server = scriptedServer({ read: [refused(503, 'unavailable', 3_000_000), job()] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await advance(1000);
    await advance(60_000);
    expect(server.reads()).toHaveLength(1);

    await advance(3_540_000);
    expect(server.reads()).toHaveLength(2);
  });

  it('starts no timer on a run that was closed before its start failed', async () => {
    const server = scriptedServer({ holdStart: true, start: [refused(503, 'unavailable', 10)] });
    const transport = server.runtime.router.forFeature('office.import');
    const run = new OfficeImportRun({
      workspace: transport,
      imports: transport,
      external: server.runtime.router.external('office.import'),
      onFinished: () => {},
      onStartLost: () => {},
      onCancelFailed: () => {},
    });
    void run.start(fileNamed('Report.docx'), 'docx', null);
    await settle();
    run.close();
    server.releaseStart();
    await settle();

    expect(jest.getTimerCount()).toBe(0);
    expect(run.getSnapshot().phase).toBe('starting');
    expect(server.blobDeletes()).toHaveLength(1);
  });

  it('does not claim that nothing started when a closed start never answered', async () => {
    const server = scriptedServer({ holdStart: true, start: [refused(0, 'unavailable')] });
    mountDialog(server);
    await pick(fileNamed('Report.docx'));
    await press('Close');
    said = [];
    server.releaseStart();
    await settle();
    for (const ms of [1000, 2000, 4000]) await advance(ms);

    expect(server.starts()).toHaveLength(4);
    expect(said).toEqual(['The import may not have started']);
  });
});

describe('a kind with two endings, unknown to the dialog', () => {
  it('takes the format from the ending, in any case', async () => {
    const server = scriptedServer();
    mountDialog(server, { kind: FAKE_KIND });
    await pick(fileNamed('Report.XLSX', 20 * MIB));

    expect(server.starts()[0].body).toMatchObject({ format: 'xlsx' });
    expect(screen.getByRole('dialog', { name: 'Import a table' })).toBeTruthy();
  });

  it('refuses a too large file with the limit of its own ending, before the upload', async () => {
    const server = scriptedServer();
    mountDialog(server, { kind: FAKE_KIND });

    await pick(fileNamed('Report.csv', 20 * MIB));
    expect(screen.getByRole('alert').textContent).toContain('10 MB');
    await pick(fileNamed('Report.xlsx', 60 * MIB));
    expect(screen.getByRole('alert').textContent).toContain('50 MB');
    expect(server.requests).toHaveLength(0);
  });

  it('uses the words of its kind', async () => {
    const server = scriptedServer({ read: [succeeded({ dropped: [{ feature: 'charts', count: 2 }] })] });
    mountDialog(server, { kind: FAKE_KIND });
    await pick(fileNamed('Report.csv'));
    await advance(1000);

    expect(screen.getByRole('listitem').textContent).toBe('Pie charts2');
  });
});
