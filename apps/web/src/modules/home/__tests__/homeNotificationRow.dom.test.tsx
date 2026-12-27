import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import type { NotificationResponse } from '../../../api/clients/notifications';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { expectAbsent } from '../../../test/expectAbsent';
import type { UserProfile } from '../../../types/achilles';
import { HomeNotificationRow } from '../HomeNotificationRow';

afterEach(() => cleanup());

const actor: UserProfile = {
  id: 'u-1',
  name: 'Alex Owner',
  initials: 'AO',
  role: 'Owner',
  orgRole: 'owner',
  departmentId: 'd-1',
  departmentName: 'Product',
  email: 'alex@acme.test',
  timezone: 'UTC',
  workingHours: '09:00-17:00',
  status: 'available',
  avatarColor: '#2563eb',
};

function makeNotif(overrides: Partial<NotificationResponse> = {}): NotificationResponse {
  return {
    id: 'n-1',
    source: 'work',
    kind: 'work_mention',
    target: { type: 'work_item', id: 'w-1', parentId: null },
    actorId: actor.id,
    preview: 'WRK-1: Check this',
    count: 1,
    isRead: false,
    isRestricted: false,
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('HomeNotificationRow kind badge', () => {
  it('renders the kind icon badge on the actor avatar and hides it when restricted', () => {
    const { container, rerender } = render(
      <TooltipProvider>
        <HomeNotificationRow
          notif={makeNotif({ kind: 'work_assigned' })}
          actor={actor}
          compact={false}
          sparkleBtnClass=""
          onOpen={() => {}}
          onHandoffToCopilot={() => {}}
        />
      </TooltipProvider>,
    );
    expect(container.querySelector('[data-notification-icon="work_assigned"]')).toBeTruthy();

    rerender(
      <TooltipProvider>
        <HomeNotificationRow
          notif={makeNotif({ kind: 'work_assigned', isRestricted: true })}
          actor={actor}
          compact={false}
          sparkleBtnClass=""
          onOpen={() => {}}
          onHandoffToCopilot={() => {}}
        />
      </TooltipProvider>,
    );
    expectAbsent(container.querySelector('[data-notification-icon]'));
  });
});
