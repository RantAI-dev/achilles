import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useAchilles } from '../../../../store/AchillesContext';
import { CalendarWorkLayer } from '../../../../modules/calendar/CalendarWorkLayer';
import { WorkspaceWorkLinks } from '../../../../modules/workspace/WorkspaceWorkLinks';
import { useConnectedWork, type ConnectedWorkController } from '../useConnectedWork';
import { Providers } from './harness';

const DOC_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';
const Q4L_209 = 'd017813a-8305-5f4a-9ae2-9457a39b554a';

let controller: ConnectedWorkController | null = null;
let latestApp: ReturnType<typeof useAchilles> | null = null;

function WorkspaceProbe() {
  const app = useAchilles();
  latestApp = app;
  controller = useConnectedWork();
  return <WorkspaceWorkLinks assetId={DOC_ID} />;
}

function LayerProbe() {
  const app = useAchilles();
  latestApp = app;
  controller = useConnectedWork();
  return (
    <CalendarWorkLayer
      selectedDate="2026-12-01"
      viewMode="day"
      visibleDates={['2026-12-01']}
    />
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  controller = null;
  latestApp = null;
});

afterEach(() => cleanup());

describe('Workspace and Calendar integration entrypoints', () => {
  it('shows Work sources and references on a Workspace doc and detaches only the reference', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <WorkspaceProbe />
      </Providers>
    );

    expect(await screen.findByRole('button', { name: 'Open Q4L-201 in Work' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Unlink Q4L-201' }));

    act(() => {
      const error = controller!.actions.addItemLink(Q4L_209, {
        sourceModule: 'workspace',
        resourceType: 'document',
        resourceId: DOC_ID,
      });
      expect(error).toBeNull();
    });
    expect(await screen.findByRole('button', { name: 'Open Q4L-209 in Work' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Unlink Q4L-209' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: 'Open Q4L-209 in Work' }))
    );
    expect(screen.getByRole('button', { name: 'Open Q4L-201 in Work' })).toBeTruthy();
    expect(latestApp!.tasks.some((task) => task.id === Q4L_209)).toBe(true);
    const asset = await demoRuntime!.fetch(`/v1/workspace/assets/${DOC_ID}`, { method: 'GET' });
    expect(asset.status).toBe(200);
  });

  it('shows opted-in Work markers in My Calendar and removes a layer per source', async () => {
    render(
      <Providers>
        <LayerProbe />
      </Providers>
    );
    expectAbsent(screen.queryByLabelText('Work calendar layers'));

    act(() => {
      const error = controller!.actions.setCalendarSubscription('project', PROJECT_ID, true);
      expect(error).toBeNull();
    });
    expect(await screen.findByLabelText('Work calendar layers')).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: /Deadline: Review Q4 Product Launch Plan timeline section on Tue, Dec 1/,
      })
    ).toBeTruthy();

    const user = userEvent.setup();
    const remove = screen.getByRole('button', { name: /Remove .* Work layer/ });
    await user.click(remove);
    await waitFor(() => expectAbsent(screen.queryByLabelText('Work calendar layers')));
    expect(latestApp).toBeTruthy();
  });
});
