// Where Drive's New menu offers an import, and what the import is told about the place.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../../api/AccessProvider';
import type { TransportRequest } from '../../../../api/http';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import {
  ENGINEERING_SPACE_ID,
  PersonaSwitcher,
  TAYLOR_ID,
  driveRuntime,
  mountDrive,
  resetDemo,
  setSelectedSpace,
  switchToUser,
  type RecordedRequest,
} from '../../drive/__tests__/demoDriveHarness';
import { SHEET_CHOICE_KEY, setSheetEditorOn } from '../../docs/liveEditor';
import { DriveNewMenu } from '../../drive/DriveNewMenu';
import { FAKE_KIND, WORD, job, offerKind } from './importHarness';

const WORD_ITEM = /Import a Word document/;
const CSV_ITEM = /Import a CSV file/;
const SERVER = { capabilities: ['workspace', 'office.import'], migrated: ['workspace'] };

let withdraw = () => {};
beforeEach(() => {
  withdraw = offerKind(WORD);
});

afterEach(() => {
  withdraw();
  cleanup();
  localStorage.removeItem(SHEET_CHOICE_KEY);
  resetDemo();
});

async function openNew() {
  await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
  await screen.findByRole('menuitem', { name: /Upload files/ });
}

describe('the import items of the New menu', () => {
  it('offers no import as shipped, whatever is chosen, and keeps Upload files', async () => {
    withdraw();
    setSheetEditorOn(true);
    mountDrive(driveRuntime([]), {
      access: { capabilities: [...SERVER.capabilities, 'docs.versions'], migrated: ['workspace', 'docs.versions'] },
    });
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();
    expect(screen.queryByRole('menuitem', { name: WORD_ITEM }) === null).toBe(true);
    expect(screen.queryByRole('menuitem', { name: CSV_ITEM }) === null).toBe(true);
    expect(screen.getByRole('menuitem', { name: /Upload files/ })).toBeTruthy();
  });

  it('the demo shows the item disabled and says it needs a server', async () => {
    mountDrive(driveRuntime([]));
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();

    const item = screen.getByRole('menuitem', { name: WORD_ITEM });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('Needs a server');
  });

  it('a server with the capability offers it, and focus returns to New when the dialog closes', async () => {
    mountDrive(driveRuntime([]), { access: SERVER });
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();
    const item = screen.getByRole('menuitem', { name: WORD_ITEM });
    expect(item.getAttribute('aria-disabled')).not.toBe('true');

    await userEvent.click(item);
    expect(await screen.findByRole('dialog', { name: 'Import a Word document' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Choose file'));
    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /^New$/ })));
  });

  it('a server without the capability has no item, in a hybrid build too', async () => {
    for (const hybrid of [false, true]) {
      mountDrive(driveRuntime([]), { access: { capabilities: ['workspace'], migrated: ['workspace'], hybrid } });
      await screen.findByText('Q4 Product Launch Plan');
      await openNew();
      expect(screen.queryByRole('menuitem', { name: WORD_ITEM }) === null).toBe(true);
      cleanup();
    }
  });

  it('a guest in My Drive has no item', async () => {
    // One creatable kind keeps the menu there for a guest, who may not upload into My Drive.
    mountDrive(driveRuntime([]), {
      access: { capabilities: [...SERVER.capabilities, 'workspace.doc'], migrated: ['workspace', 'workspace.doc'] },
      extra: <PersonaSwitcher />,
    });
    await act(async () => switchToUser!(TAYLOR_ID));
    await userEvent.click(await screen.findByRole('button', { name: /^New$/ }));
    await screen.findByRole('menuitem', { name: 'Document' });

    expect(screen.queryByRole('menuitem', { name: WORD_ITEM }) === null).toBe(true);
  });

  it('a Space sends its own id with the upload and the start, and attaches nothing', async () => {
    const recorded: RecordedRequest[] = [];
    const demo = driveRuntime(recorded);
    const inner = demo.router.forFeature('workspace');
    const transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (!req.path.startsWith('/v1/office/')) return inner.request<T>(req);
        recorded.push({ method: req.method, path: req.path, body: req.body });
        return job({ spaceId: ENGINEERING_SPACE_ID }) as T;
      },
    };
    mountDrive(
      { ...demo, router: { ...demo.router, forFeature: () => transport } },
      { access: SERVER, extra: <PersonaSwitcher /> }
    );
    await screen.findByText('Q4 Product Launch Plan');
    await act(async () => setSelectedSpace!(ENGINEERING_SPACE_ID));
    await openNew();
    await userEvent.click(screen.getByRole('menuitem', { name: WORD_ITEM }));
    await userEvent.upload(await screen.findByLabelText('File to import'), new File(['PK docx'], 'Plan.docx'));

    const start = await waitFor(() => {
      const found = recorded.find((r) => r.path === '/v1/office/imports');
      if (!found) throw new Error('not started yet');
      return found;
    });
    expect(start.body).toMatchObject({ format: 'docx', spaceId: ENGINEERING_SPACE_ID });
    const upload = recorded.find((r) => r.path === '/v1/workspace/uploads');
    expect(upload!.body).toMatchObject({ spaceId: ENGINEERING_SPACE_ID });
    expect(recorded.filter((r) => r.path === '/v1/workspace/files')).toEqual([]);
  });

  it('offers a CSV file only where the new sheet screen opens, as soon as it is chosen', async () => {
    const withSheets = { ...SERVER, capabilities: [...SERVER.capabilities, 'docs.versions'], migrated: ['workspace', 'docs.versions'] };
    mountDrive(driveRuntime([]), { access: withSheets });
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();
    expect(screen.queryByRole('menuitem', { name: CSV_ITEM }) === null).toBe(true);

    act(() => setSheetEditorOn(true));
    await userEvent.click(await screen.findByRole('menuitem', { name: CSV_ITEM }));
    expect(await screen.findByRole('dialog', { name: 'Import a CSV file' })).toBeTruthy();
    expect(screen.getByLabelText('File to import').getAttribute('accept')).toBe('.csv');
  });

  it('offers no CSV file on a server without a door to an open sheet, whatever is chosen', async () => {
    setSheetEditorOn(true);
    mountDrive(driveRuntime([]), { access: SERVER });
    await screen.findByText('Q4 Product Launch Plan');
    await openNew();
    expect(screen.queryByRole('menuitem', { name: CSV_ITEM }) === null).toBe(true);
  });

  it('lists a second kind with no change to the menu', async () => {
    render(
      <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['office.import']}>
        <TooltipProvider>
          <DriveNewMenu
            canEdit
            canUpload
            onUploadFiles={() => {}}
            onCreateAsset={() => {}}
            onOpenBaseTemplate={() => {}}
            importPlace={{ spaceId: null, onOpenAsset: () => {} }}
            importKinds={[FAKE_KIND]}
          />
        </TooltipProvider>
      </AccessProvider>
    );
    await openNew();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Import a table' }));

    const input = await screen.findByLabelText('File to import');
    expect(input.getAttribute('accept')).toBe('.xlsx,.csv');
  });
});
