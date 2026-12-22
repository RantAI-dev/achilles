import { useState } from 'react';
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import type { SpaceResponse } from '../../../api/clients/workspace';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, scriptedRuntime, type Route } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { expectAbsent } from '../../../test/expectAbsent';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { SpaceDeleteSection } from '../SpaceDeleteSection';
import { SpaceSettingsDialog } from '../SpaceSettingsDialog';

const SPACE_ID = '0193b2c4-0000-7000-8000-000000000401';
const DELETE_KEY = `DELETE /v1/workspace/spaces/${SPACE_ID}`;

function space(overrides: Partial<SpaceResponse> = {}): SpaceResponse {
  return {
    id: SPACE_ID,
    name: 'Aurora Room',
    description: '',
    visibility: 'private',
    defaultAccess: 'edit',
    teamId: null,
    isTeamDefault: false,
    icon: 'lock',
    createdAt: '2026-11-11T08:30:00.000Z',
    updatedAt: '2026-11-11T08:30:00.000Z',
    access: { role: 'manager', canManage: true, canCreateAssets: true },
    ...overrides,
  };
}

/** The live Drive selection, rendered where a test can read it and with its setters captured. */
type SelectionSetters = Pick<
  ReturnType<typeof useAchilles>,
  'setSelectedSpaceId' | 'setDriveSection' | 'setActiveAssetId'
>;
let selectionSetters: SelectionSetters | null = null;

function SelectionProbe() {
  const { selectedSpaceId, driveSection, activeAssetId, setSelectedSpaceId, setDriveSection, setActiveAssetId } =
    useAchilles();
  selectionSetters = { setSelectedSpaceId, setDriveSection, setActiveAssetId };
  return (
    <div>
      <span data-testid="probe-selected">{selectedSpaceId ?? 'null'}</span>
      <span data-testid="probe-section">{driveSection}</span>
      <span data-testid="probe-asset">{activeAssetId ?? 'null'}</span>
    </div>
  );
}

function probeText(testId: string): string {
  return screen.getByTestId(testId).textContent ?? '';
}

function mount(routes: Record<string, Route>, view: SpaceResponse, onDeleted: () => void) {
  const features = ['workspace'];
  const { runtime, calls } = scriptedRuntime(routes, { migrated: features });
  runtime.setCapabilities(features);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <SelectionProbe />
              <SpaceDeleteSection space={view} onDeleted={onDeleted} />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return calls;
}

function armDelete(name: string) {
  const input = screen.getByLabelText(`Type ${name} to confirm`);
  fireEvent.change(input, { target: { value: name } });
  return screen.getByRole('button', { name: 'Delete Space' });
}

afterEach(() => {
  cleanup();
});

describe('SpaceDeleteSection', () => {
  it('enables Delete only on the exact Space name, then deletes, resets the live selection, and closes', async () => {
    let serverDeleted = false;
    let closedByCallback = false;
    const calls = mount(
      {
        [DELETE_KEY]: () => {
          serverDeleted = true;
          return new Response(null, { status: 204 });
        },
      },
      space(),
      () => {
        closedByCallback = true;
      },
    );

    // The Space being deleted is the selected one, on its wiki section, with a file open.
    act(() => {
      selectionSetters!.setSelectedSpaceId(SPACE_ID);
      selectionSetters!.setDriveSection('wiki');
      selectionSetters!.setActiveAssetId('asset-1');
    });
    expect(probeText('probe-selected')).toBe(SPACE_ID);
    expect(probeText('probe-section')).toBe('wiki');
    expect(probeText('probe-asset')).toBe('asset-1');

    const button = screen.getByRole('button', { name: 'Delete Space' });
    expect(button).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('Type Aurora Room to confirm'), {
      target: { value: 'Aurora' },
    });
    expect(button).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText('Type Aurora Room to confirm'), {
      target: { value: 'Aurora Room' },
    });
    expect(button).toHaveProperty('disabled', false);

    fireEvent.click(button);

    // Each outcome is asserted on its own evidence: the DELETE went out, the server
    // answered it, the host was told to close, and the selection was reset.
    await waitFor(() => expect(closedByCallback).toBe(true));
    expect(serverDeleted).toBe(true);
    expect(calls.some((c) => c.key === DELETE_KEY)).toBe(true);
    expect(probeText('probe-selected')).toBe('null');
    expect(probeText('probe-section')).toBe('all');
    expect(probeText('probe-asset')).toBe('null');
  });

  it('is absent for someone who cannot manage the Space', () => {
    mount(
      {},
      space({ access: { role: 'viewer', canManage: false, canCreateAssets: false } }),
      () => {},
    );
    expectAbsent(screen.queryByRole('button', { name: 'Delete Space' }));
    expectAbsent(screen.queryByLabelText(/Type .* to confirm/));
  });

  it('explains a team default Space and keeps Delete disabled', () => {
    mount({}, space({ isTeamDefault: true }), () => {});
    expect(screen.getByText(/team's default Space/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete Space' })).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Type Aurora Room to confirm')).toHaveProperty('disabled', true);
  });

  it.each([
    ['space_team_default', 'Unlink it from the team'],
    ['space_not_empty', 'including files in Trash'],
    ['space_legal_hold', 'legal hold'],
  ] as const)('shows the remedy for a %s refusal and stays open', async (code, remedy) => {
    let closed = false;
    mount(
      {
        [DELETE_KEY]: () => envelope(409, code),
      },
      space(),
      () => {
        closed = true;
      },
    );
    fireEvent.click(armDelete('Aurora Room'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(remedy);
    expect(closed).toBe(false);
  });
});


/** A deferred answer, so a test can act while the request is still in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const DETAIL_KEY = `GET /v1/workspace/spaces/${SPACE_ID}`;
const MEMBERS_KEY = `GET /v1/workspace/spaces/${SPACE_ID}/members?limit=100`;

describe('deleting the open Space from Space settings', () => {
  it('blocks close and save while the delete is pending, then closes, resets navigation, and never refetches the deleted Space', async () => {
    const gate = deferred<unknown>();
    let serverDeleted = false;
    let closeRequests = 0;
    const features = ['workspace'];
    const { runtime, calls } = scriptedRuntime(
      {
        [DETAIL_KEY]: () => Response.json(space()),
        [MEMBERS_KEY]: () =>
          Response.json({ data: [], nextCursor: null }),
        [DELETE_KEY]: () =>
          gate.promise.then(() => {
            serverDeleted = true;
            return new Response(null, { status: 204 });
          }),
      },
      { migrated: features },
    );
    runtime.setCapabilities(features);

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <SelectionProbe />
          <SpaceSettingsDialog
            spaceId={SPACE_ID}
            open={open}
            onOpenChange={(next) => {
              if (!next) closeRequests += 1;
              setOpen(next);
            }}
          />
        </>
      );
    }

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <Harness />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    // The Space being deleted is the selected one, on its wiki section, with a file open.
    act(() => {
      selectionSetters!.setSelectedSpaceId(SPACE_ID);
      selectionSetters!.setDriveSection('wiki');
      selectionSetters!.setActiveAssetId('asset-9');
    });

    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    await within(dialog).findByRole('textbox', { name: 'Type Aurora Room to confirm' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Type Aurora Room to confirm' }), {
      target: { value: 'Aurora Room' },
    });
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Delete Space' })).toHaveProperty('disabled', false),
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Space' }));
    await waitFor(() => expect(calls.some((c) => c.key === DELETE_KEY)).toBe(true));

    // While the delete is in flight the dialog cannot be dismissed and cannot save:
    // closing would lose a refusal, saving would race the delete.
    expect(screen.getByRole('dialog', { name: 'Space Settings' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', true);
    expect(within(dialog).getByRole('button', { name: 'Save Changes' })).toHaveProperty('disabled', true);
    expect(within(dialog).getByRole('button', { name: 'Close dialog' })).toHaveProperty('disabled', true);
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'Space Settings' })).toBeTruthy();
    expect(closeRequests).toBe(0);
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);

    gate.resolve(null);

    // The server answered, the real dialog closed through its own onOpenChange, and
    // the still-selected Space's navigation reset — each on its own evidence.
    await waitFor(() => expect(serverDeleted).toBe(true));
    await waitFor(() => {
      expectAbsent(screen.queryByRole('dialog', { name: 'Space Settings' }));
    });
    expect(closeRequests).toBe(1);
    expect(probeText('probe-selected')).toBe('null');
    expect(probeText('probe-section')).toBe('all');
    expect(probeText('probe-asset')).toBe('null');

    // Nothing re-read the deleted Space (detail or members) after the delete answered:
    // the dialog was still unmounting when the mutation succeeded.
    const deleteIndex = calls.findIndex((c) => c.key === DELETE_KEY);
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    const afterDelete = calls.slice(deleteIndex + 1);
    expect(afterDelete.some((c) => c.key === DETAIL_KEY)).toBe(false);
    expect(afterDelete.some((c) => c.key.startsWith(`GET /v1/workspace/spaces/${SPACE_ID}/members`))).toBe(false);
  }, 20000);
});

describe('a delete that resolves after its section unmounted', () => {
  it('leaves the newer Space selection and dialog alone', async () => {
    const gate = deferred<unknown>();
    let serverDeleted = false;
    let closedByCallback = false;
    const features = ['workspace'];
    const { runtime, calls } = scriptedRuntime(
      {
        [DELETE_KEY]: () =>
          gate.promise.then(() => {
            serverDeleted = true;
            return new Response(null, { status: 204 });
          }),
      },
      { migrated: features },
    );
    runtime.setCapabilities(features);

    let toggleSection: (() => void) | null = null;
    function Harness() {
      const [show, setShow] = useState(true);
      toggleSection = () => setShow((v) => !v);
      return (
        <>
          <SelectionProbe />
          {show && (
            <SpaceDeleteSection
              space={space()}
              onDeleted={() => {
                closedByCallback = true;
              }}
            />
          )}
        </>
      );
    }

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <Harness />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    act(() => {
      selectionSetters!.setSelectedSpaceId(SPACE_ID);
      selectionSetters!.setDriveSection('wiki');
      selectionSetters!.setActiveAssetId('asset-1');
    });
    fireEvent.click(armDelete('Aurora Room'));
    await waitFor(() => expect(calls.some((c) => c.key === DELETE_KEY)).toBe(true));

    // The user switches Spaces while the delete is in flight: the keyed section for
    // the deleted Space unmounts, and the newer Space becomes the selection.
    const NEW_SPACE_ID = '0193b2c4-0000-7000-8000-000000000402';
    act(() => {
      toggleSection!();
      selectionSetters!.setSelectedSpaceId(NEW_SPACE_ID);
    });
    expectAbsent(screen.queryByRole('button', { name: 'Delete Space' }));

    gate.resolve(null);
    await waitFor(() => expect(serverDeleted).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // The stale resolution touched nothing: the newer selection stands and no host
    // was told a deletion finished under it.
    expect(probeText('probe-selected')).toBe(NEW_SPACE_ID);
    expect(probeText('probe-section')).toBe('wiki');
    expect(probeText('probe-asset')).toBe('asset-1');
    expect(closedByCallback).toBe(false);
  });
});

describe('a save already in flight', () => {
  it('disables the armed Delete button and never sends DELETE beside the PATCH', async () => {
    const gate = deferred<unknown>();
    const features = ['workspace'];
    const { runtime, calls } = scriptedRuntime(
      {
        [DETAIL_KEY]: () => Response.json(space()),
        [MEMBERS_KEY]: () => Response.json({ data: [], nextCursor: null }),
        [`PATCH /v1/workspace/spaces/${SPACE_ID}`]: () =>
          gate.promise.then(() => Response.json(space({ name: 'Aurora Renamed' }))),
        [DELETE_KEY]: () => new Response(null, { status: 204 }),
      },
      { migrated: features },
    );
    runtime.setCapabilities(features);

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <SpaceSettingsDialog spaceId={SPACE_ID} open={open} onOpenChange={setOpen} />
      );
    }

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <Harness />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Space Settings' });
    await within(dialog).findByRole('textbox', { name: 'Type Aurora Room to confirm' });
    // Rename the Space (a PATCH-worthy edit), and arm the delete beside it.
    fireEvent.change(within(dialog).getByDisplayValue('Aurora Room'), {
      target: { value: 'Aurora Renamed' },
    });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Type Aurora Room to confirm' }), {
      target: { value: 'Aurora Room' },
    });
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Delete Space' })).toHaveProperty('disabled', false),
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === `PATCH /v1/workspace/spaces/${SPACE_ID}`)).toBe(true),
    );

    // While the PATCH is pending the armed delete is disabled and cannot fire.
    const deleteButton = within(dialog).getByRole('button', { name: 'Delete Space' });
    expect(deleteButton).toHaveProperty('disabled', true);
    await userEvent.click(deleteButton);
    expect(calls.some((c) => c.key === DELETE_KEY)).toBe(false);

    gate.resolve(null);
    await waitFor(() => {
      expectAbsent(screen.queryByRole('dialog', { name: 'Space Settings' }));
    });
    expect(calls.filter((c) => c.key.startsWith('PATCH'))).toHaveLength(1);
    expect(calls.some((c) => c.key === DELETE_KEY)).toBe(false);
  }, 20000);
});
