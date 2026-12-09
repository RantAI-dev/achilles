import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen } from '@testing-library/react';
import { createDemoRuntime } from '../../../demo';
import { getMeetingsNavSnapshot, setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  JORDAN_ID,
  createMeetingViaApi,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

describe('meeting page on a phone', () => {
  it('has a Back to meetings button that returns to the list', async () => {
    const demo = createDemoRuntime();
    const created = await createMeetingViaApi(demo, ALEX_ID, {
      title: 'Phone Back Test',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    mountMeetingsPage(demo, ALEX_ID);

    const back = await screen.findByRole('button', { name: 'Back to meetings' });
    fireEvent.click(back);
    expect(getMeetingsNavSnapshot().activeMeetingId).toBeNull();
  });
});
