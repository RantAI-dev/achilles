import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime, type Route } from '../../../auth/__tests__/fakeServer';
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

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Remove member
      </button>
      <RemainingDirectGrantsDialog open={open} targets={[TARGET]} onOpenChange={setOpen} />
    </div>
  );
}

function mount(routes: Record<string, Route>) {
  const features = ['workspace'];
  const { runtime, calls } = scriptedRuntime(routes, { migrated: features });
  runtime.setCapabilities(features);
  render(
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
        <Harness />
      </AccessProvider>
    </RuntimeProvider>,
  );
  return calls;
}

afterEach(() => {
  document.body.innerHTML = '';
});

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
      expect(screen.queryByText('Budget plan')).toBeNull();
    });
    expect(calls.some((call) => call.key === REMOVE_KEY)).toBe(false);
  });

  it('closes by itself when nothing remains', async () => {
    mount({
      [LIST_KEY]: () => Response.json({ data: [], nextCursor: null }),
    });

    fireEvent.click(screen.getByText('Remove member'));
    await waitFor(() => {
      expect(screen.queryByText('Direct grants still held')).toBeNull();
    });
    expect(screen.queryByText('Remove all (0)')).toBeNull();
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
});
