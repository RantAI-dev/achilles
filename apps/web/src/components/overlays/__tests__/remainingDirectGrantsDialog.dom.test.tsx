import { describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, type Route } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { RemainingDirectGrantsDialog, type RemainingGrantsTarget } from '../RemainingDirectGrantsDialog';

const AT = '2026-11-11T08:30:00.000Z';
const SPACE_ID = '0193b2c4-0000-7000-8000-000000000301';
const USER_ID = '0193b2c4-0000-7000-8000-000000000302';
const TARGET: RemainingGrantsTarget = {
  spaceId: SPACE_ID,
  spaceName: 'Client room',
  userId: USER_ID,
  displayName: 'Mira Chen',
};
const LIST_KEY = `GET /v1/workspace/spaces/${SPACE_ID}/members/${USER_ID}/remaining-direct-grants?limit=100`;
const REMOVE_KEY = `POST /v1/workspace/spaces/${SPACE_ID}/members/${USER_ID}/remaining-direct-grants/remove-all`;

function grant(id: string, title: string, role: string) {
  return {
    grantId: id,
    assetId: `0193b2c4-0000-7000-8000-0000000004${id}`,
    assetTitle: title,
    role,
    grantedBy: null,
    createdAt: AT,
  };
}

function Harness({ targets = [TARGET] }: { targets?: RemainingGrantsTarget[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Remove member
      </button>
      <RemainingDirectGrantsDialog open={open} targets={targets} onOpenChange={setOpen} />
    </div>
  );
}

function mount(routes: Record<string, Route>, targets?: RemainingGrantsTarget[]) {
  const features = ['workspace'];
  const { runtime, calls } = scriptedRuntime(routes, { migrated: features });
  runtime.setCapabilities(features);
  render(
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
        <Harness targets={targets} />
      </AccessProvider>
    </RuntimeProvider>,
  );
  return calls;
}

const TARGET2: RemainingGrantsTarget = {
  spaceId: '0193b2c4-0000-7000-8000-000000000303',
  spaceName: 'Finance room',
  userId: '0193b2c4-0000-7000-8000-000000000304',
  displayName: 'Hannah Brooks',
};
const LIST2_KEY = `GET /v1/workspace/spaces/${TARGET2.spaceId}/members/${TARGET2.userId}/remaining-direct-grants?limit=100`;

function OverlapHarness() {
  const [open, setOpen] = useState(false);
  const [targets, setTargets] = useState<RemainingGrantsTarget[]>([TARGET]);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <button type="button" onClick={() => setTargets([TARGET, TARGET2])}>
        Add second target
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        Close externally
      </button>
      <RemainingDirectGrantsDialog open={open} targets={targets} onOpenChange={setOpen} />
    </div>
  );
}

function mountOverlap(routes: Record<string, Route>) {
  const features = ['workspace'];
  const { runtime, calls } = scriptedRuntime(routes, { migrated: features });
  runtime.setCapabilities(features);
  render(
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
        <OverlapHarness />
      </AccessProvider>
    </RuntimeProvider>,
  );
  return calls;
}

function deferredBody<T>() {
  let resolve!: (body: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('remaining direct grants dialog', () => {
  it('lists the grants, removes them all, then confirms with focus on Close', async () => {
    let removed = false;
    const calls = mount({
      [LIST_KEY]: () =>
        Response.json({
          data: removed
            ? []
            : [grant('01', 'Budget plan', 'viewer'), grant('02', 'Roadmap', 'editor')],
          nextCursor: null,
        }),
      [REMOVE_KEY]: () => {
        removed = true;
        return Response.json({ removedCount: 2, nextCursor: null });
      },
    });

    fireEvent.click(screen.getByText('Remove member'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
    expect(screen.getByText('Roadmap')).toBeTruthy();
    expect(screen.getByText(/does not remove access through a group or team/)).toBeTruthy();

    fireEvent.click(screen.getByText('Remove all (2)'));
    expect(await screen.findByText('Direct grants removed')).toBeTruthy();
    expect(screen.getByText(/Removed 2 direct grants/)).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe('Close');
    });
    expect(calls.some((call) => call.key === REMOVE_KEY)).toBe(true);
  });

  it('Keep closes without removing anything', async () => {
    const calls = mount({
      [LIST_KEY]: () => Response.json({ data: [grant('01', 'Budget plan', 'viewer')], nextCursor: null }),
      [REMOVE_KEY]: () => Response.json({ removedCount: 1, nextCursor: null }),
    });

    fireEvent.click(screen.getByText('Remove member'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
    fireEvent.click(screen.getByText('Keep'));
    await waitFor(() => {
      expectAbsent(screen.queryByText('Budget plan'));
    });
    expect(calls.some((call) => call.key === REMOVE_KEY)).toBe(false);
  });

  it('never opens when nothing remains, and focus stays where it was', async () => {
    const calls = mount({
      [LIST_KEY]: () => Response.json({ data: [], nextCursor: null }),
    });

    const opener = screen.getByText('Remove member');
    opener.focus();
    fireEvent.click(opener);
    // Not at click time (the load is running)...
    expectAbsent(screen.queryByText('Direct grants still held'));
    // ...and not after it settles: the dialog never took focus or appeared.
    await waitFor(() => {
      expect(calls.some((call) => call.key === LIST_KEY)).toBe(true);
    });
    expectAbsent(screen.queryByText('Direct grants still held'));
    expectAbsent(screen.queryByText('Remove all (0)'));
    expect(document.activeElement).toBe(opener);
  });

  it('a failed list says so and offers Retry, and removing the member already happened', async () => {
    let fail = true;
    mount({
      [LIST_KEY]: () => {
        if (fail) {
          return new Response(
            JSON.stringify({ error: { code: 'internal', message: 'm', requestId: 'r1' } }),
            { status: 500, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r1' } },
          );
        }
        return Response.json({ data: [grant('01', 'Budget plan', 'viewer')], nextCursor: null });
      },
    });

    fireEvent.click(screen.getByText('Remove member'));
    expect(await screen.findByText('Try again')).toBeTruthy();
    await act(async () => {
      fail = false;
    });
    fireEvent.click(screen.getByText('Try again'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
  });

  it('one Space whose list failed does not block Remove all for the others', async () => {
    const SPACE2_ID = '0193b2c4-0000-7000-8000-000000000303';
    const USER2_ID = '0193b2c4-0000-7000-8000-000000000304';
    const LIST2_KEY = `GET /v1/workspace/spaces/${SPACE2_ID}/members/${USER2_ID}/remaining-direct-grants?limit=100`;
    const REMOVE2_KEY = `POST /v1/workspace/spaces/${SPACE2_ID}/members/${USER2_ID}/remaining-direct-grants/remove-all`;
    let removedB = false;
    const calls = mount(
      {
        [LIST_KEY]: () =>
          new Response(JSON.stringify({ error: { code: 'internal', message: 'm', requestId: 'r2' } }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'r2' },
          }),
        [LIST2_KEY]: () =>
          Response.json({ data: removedB ? [] : [grant('07', 'Invoice draft', 'viewer')], nextCursor: null }),
        [REMOVE_KEY]: () => Response.json({ removedCount: 1, nextCursor: null }),
        [REMOVE2_KEY]: () => {
          removedB = true;
          return Response.json({ removedCount: 1, nextCursor: null });
        },
      },
      [
        TARGET,
        { spaceId: SPACE2_ID, spaceName: 'Finance room', userId: USER2_ID, displayName: 'Hannah Brooks' },
      ],
    );

    fireEvent.click(screen.getByText('Remove member'));
    expect(await screen.findByText('Invoice draft')).toBeTruthy();
    expect(await screen.findByText('Try again')).toBeTruthy();
    const removeAll = screen.getByText('Remove all (1)') as HTMLButtonElement;
    expect(removeAll.disabled).toBe(false);

    fireEvent.click(removeAll);
    // Not done: the failed Space was not checked, so the dialog stays with its Retry.
    expect(await screen.findByText('Direct grants still held')).toBeTruthy();
    expectAbsent(screen.queryByText('Direct grants removed'));
    expect(await screen.findByText('Try again')).toBeTruthy();
    expectAbsent(screen.queryByText('Invoice draft'));
    expect(calls.some((call) => call.key === REMOVE2_KEY)).toBe(true);
    expect(calls.some((call) => call.key === REMOVE_KEY)).toBe(false);
  });

  it('a removal that stops making progress ends with an error instead of looping', async () => {
    let removeCalls = 0;
    const stuck = () => {
      removeCalls += 1;
      return Response.json({ removedCount: 0, nextCursor: 'cursor-1' });
    };
    const calls = mount({
      [LIST_KEY]: () => Response.json({ data: [grant('01', 'Budget plan', 'viewer')], nextCursor: null }),
      [REMOVE_KEY]: stuck,
      [`${REMOVE_KEY}?cursor=cursor-1`]: stuck,
    });

    fireEvent.click(screen.getByText('Remove member'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
    fireEvent.click(screen.getByText('Remove all (1)'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('could not be removed');
    expect(removeCalls).toBe(2);
    // The lists were reloaded after the failure, so the count is right again.
    expect(calls.filter((call) => call.key === LIST_KEY).length).toBeGreaterThanOrEqual(2);
    expect((screen.getByRole('button', { name: 'Keep' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a stale empty load does not close the dialog a newer load fills', async () => {
    const gateA = deferredBody<{ data: unknown[]; nextCursor: null }>();
    mountOverlap({
      [LIST_KEY]: () => gateA.promise.then((body) => Response.json(body)),
      [LIST2_KEY]: () => Response.json({ data: [grant('07', 'Invoice draft', 'viewer')], nextCursor: null }),
    });

    fireEvent.click(screen.getByText('Open dialog'));
    fireEvent.click(screen.getByText('Add second target'));
    gateA.resolve({ data: [], nextCursor: null });

    expect(await screen.findByText('Invoice draft')).toBeTruthy();
    expect(screen.getByText('Direct grants still held')).toBeTruthy();
  });

  it('overlapping loads for two people both land', async () => {
    const gateA = deferredBody<{ data: unknown[]; nextCursor: null }>();
    mountOverlap({
      [LIST_KEY]: () => gateA.promise.then((body) => Response.json(body)),
      [LIST2_KEY]: () => Response.json({ data: [grant('07', 'Invoice draft', 'viewer')], nextCursor: null }),
    });

    fireEvent.click(screen.getByText('Open dialog'));
    fireEvent.click(screen.getByText('Add second target'));
    gateA.resolve({ data: [grant('01', 'Budget plan', 'viewer')], nextCursor: null });

    expect(await screen.findByText('Budget plan')).toBeTruthy();
    expect(await screen.findByText('Invoice draft')).toBeTruthy();
  });

  it('a second person added while the first removal runs stays listed and removable', async () => {
    const gate = deferredBody<{ removedCount: number; nextCursor: null }>();
    let removed = false;
    const calls = mountOverlap({
      [LIST_KEY]: () =>
        Response.json({ data: removed ? [] : [grant('01', 'Budget plan', 'viewer')], nextCursor: null }),
      [LIST2_KEY]: () => Response.json({ data: [grant('07', 'Invoice draft', 'viewer')], nextCursor: null }),
      [REMOVE_KEY]: () => {
        removed = true;
        return gate.promise.then((body) => Response.json(body));
      },
    });

    fireEvent.click(screen.getByText('Open dialog'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
    fireEvent.click(screen.getByText('Remove all (1)'));
    // The first person's removal is in flight when a second person is added.
    fireEvent.click(screen.getByText('Add second target'));
    gate.resolve({ removedCount: 1, nextCursor: null });

    // The answer must not hide the second person behind the done state.
    expect(await screen.findByText('Invoice draft')).toBeTruthy();
    expect(screen.getByText('Direct grants still held')).toBeTruthy();
    expectAbsent(screen.queryByText('Direct grants removed'));
    expect(screen.getByText('Remove all (1)')).toBeTruthy();
    expect(calls.some((call) => call.key === LIST2_KEY)).toBe(true);
  });

  it('people added during a removal are loaded by that removal alone, without a loop', async () => {
    const gate = deferredBody<{ removedCount: number; nextCursor: null }>();
    const slowSecond = deferredBody<{ data: unknown[]; nextCursor: null }>();
    let removed = false;
    const calls = mountOverlap({
      [LIST_KEY]: () =>
        Response.json({ data: removed ? [] : [grant('01', 'Budget plan', 'viewer')], nextCursor: null }),
      [LIST2_KEY]: () => slowSecond.promise.then((body) => Response.json(body)),
      [REMOVE_KEY]: () => {
        removed = true;
        return gate.promise.then((body) => Response.json(body));
      },
    });
    const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    fireEvent.click(screen.getByText('Open dialog'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
    fireEvent.click(screen.getByText('Remove all (1)'));
    fireEvent.click(screen.getByText('Add second target'));
    await pause(30);
    // Still removing: nothing else loads, and no second removal can start.
    expect(calls.filter((call) => call.key === LIST2_KEY)).toHaveLength(0);
    expect((screen.getByText('Removing…') as HTMLButtonElement).disabled).toBe(true);

    gate.resolve({ removedCount: 1, nextCursor: null });
    await pause(30);
    // The second person's list answers late: the dialog is still there and then shows it.
    slowSecond.resolve({ data: [grant('07', 'Invoice draft', 'viewer')], nextCursor: null });
    expect(await screen.findByText('Invoice draft')).toBeTruthy();
    expect(screen.getByText('Remove all (1)')).toBeTruthy();
    await pause(100);
    expect(calls.filter((call) => call.key === REMOVE_KEY)).toHaveLength(1);
    expect(calls.filter((call) => call.key === LIST2_KEY)).toHaveLength(1);
  });

  it('a person added while the removal reloads is loaded too', async () => {
    const reload = deferredBody<{ data: unknown[]; nextCursor: null }>();
    let removed = false;
    mountOverlap({
      [LIST_KEY]: () =>
        removed
          ? reload.promise.then((body) => Response.json(body))
          : Response.json({ data: [grant('01', 'Budget plan', 'viewer')], nextCursor: null }),
      [LIST2_KEY]: () => Response.json({ data: [grant('07', 'Invoice draft', 'viewer')], nextCursor: null }),
      [REMOVE_KEY]: () => {
        removed = true;
        return Response.json({ removedCount: 1, nextCursor: null });
      },
    });
    fireEvent.click(screen.getByText('Open dialog'));
    expect(await screen.findByText('Budget plan')).toBeTruthy();
    fireEvent.click(screen.getByText('Remove all (1)'));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
    fireEvent.click(screen.getByText('Add second target'));
    reload.resolve({ data: [], nextCursor: null });
    expect(await screen.findByText('Invoice draft')).toBeTruthy();
    expectAbsent(screen.queryByText('Direct grants removed'));
  });

  it('a load answered after an external close does not reopen the dialog', async () => {
    const gateA = deferredBody<{ data: unknown[]; nextCursor: null }>();
    mountOverlap({
      [LIST_KEY]: () => gateA.promise.then((body) => Response.json(body)),
    });

    fireEvent.click(screen.getByText('Open dialog'));
    fireEvent.click(screen.getByText('Close externally'));
    gateA.resolve({ data: [grant('01', 'Budget plan', 'viewer')], nextCursor: null });

    await waitFor(() => {
      expectAbsent(screen.queryByText('Direct grants still held'));
    });
    expectAbsent(screen.queryByText('Budget plan'));
  });
});
