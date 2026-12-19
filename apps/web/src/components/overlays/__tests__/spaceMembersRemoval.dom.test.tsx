import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, scriptedRuntime } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { TooltipProvider } from '../../ui/tooltip';
import { SpaceMembersList } from '../SpaceMembersList';

const SPACE_ID = '0193b2c4-0000-7000-8000-000000000401';
const JORDAN_ID = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
const MEMBERS_KEY = `GET /v1/workspace/spaces/${SPACE_ID}/members?limit=100`;
const DELETE_KEY = `DELETE /v1/workspace/spaces/${SPACE_ID}/members/${JORDAN_ID}`;
const LIST_KEY = `GET /v1/workspace/spaces/${SPACE_ID}/members/${JORDAN_ID}/remaining-direct-grants?limit=100`;

describe('SpaceMembersList removal', () => {
  it('opens the remaining-grants dialog from the parent after the row is already gone', async () => {
    let removed = false;
    const features = ['workspace'];
    const { runtime, calls } = scriptedRuntime(
      {
        [MEMBERS_KEY]: () =>
          Response.json({
            data: removed ? [] : [{ userId: JORDAN_ID, displayName: 'Jordan Lee', role: 'member' }],
            nextCursor: null,
          }),
        [DELETE_KEY]: () => {
          removed = true;
          return new Response(null, { status: 204 });
        },
        [LIST_KEY]: () =>
          Response.json({
            data: [
              {
                grantId: '0193b2c4-0000-7000-8000-000000000501',
                assetId: '0193b2c4-0000-7000-8000-000000000502',
                assetTitle: 'Budget plan',
                role: 'viewer',
                grantedBy: null,
                createdAt: '2026-11-11T08:30:00.000Z',
              },
            ],
            nextCursor: null,
          }),
      },
      { migrated: features },
    );
    runtime.setCapabilities(features);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <TooltipProvider>
                <SpaceMembersList spaceId={SPACE_ID} spaceName="Aurora launch room" />
              </TooltipProvider>
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Jordan Lee')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Jordan Lee' }));

    // The removal's invalidation refetches the member list (now without Jordan, so the
    // row unmounts) before the dialog opens: the opening cannot depend on the row.
    await waitFor(() => {
      expectAbsent(screen.queryByRole('button', { name: 'Remove Jordan Lee' }));
    });
    expect(await screen.findByText('Direct grants still held')).toBeTruthy();
    expect(await screen.findByText('Budget plan')).toBeTruthy();

    const deleteIndex = calls.findIndex((call) => call.key === DELETE_KEY);
    const listIndex = calls.findIndex((call) => call.key === LIST_KEY);
    expect(deleteIndex).toBeGreaterThanOrEqual(0);
    expect(listIndex).toBeGreaterThan(deleteIndex);
  });
});
