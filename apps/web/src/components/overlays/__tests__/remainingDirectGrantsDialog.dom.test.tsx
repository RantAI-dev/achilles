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
    expect(await screen.findByText('Direct grants removed')).toBeTruthy();
    expect(calls.some((call) => call.key === REMOVE2_KEY)).toBe(true);
    expect(calls.some((call) => call.key === REMOVE_KEY)).toBe(false);
  });
});
