import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingHeader } from '../MeetingHeader';

const meeting = (over: Partial<MeetingDetail>) =>
  ({ id: 'm1', title: 'Header Meeting', status: 'idle', endReason: null, scheduleState: null, expiresAt: null, ...over }) as MeetingDetail;

const renderHeader = (m: MeetingDetail, onOpenCalendarEvent?: () => void) =>
  render(
    <TooltipProvider>
      <MeetingHeader meeting={m} onOpenCalendarEvent={onOpenCalendarEvent} />
    </TooltipProvider>
  );

describe('MeetingHeader', () => {
  it('shows no status for an upcoming meeting, and no New Meeting button', () => {
    renderHeader(meeting({}));
    expect(screen.getByRole('heading', { name: 'Header Meeting' })).toBeTruthy();
    expectAbsent(screen.queryByText('Not started'));
    expectAbsent(screen.queryByRole('button', { name: 'New Meeting' }));
  });

  it('shows Live while live, and why a closed meeting closed', () => {
    const { unmount } = renderHeader(meeting({ status: 'live' }));
    expect(screen.getByText('Live')).toBeTruthy();
    unmount();
    renderHeader(meeting({ status: 'ended', endReason: 'host_ended' }));
    expect(screen.getByText('Ended · Ended by host')).toBeTruthy();
  });

  it('opens the calendar event only when the meeting has one', () => {
    const { unmount } = renderHeader(meeting({}));
    expectAbsent(screen.queryByRole('button', { name: 'Open in Calendar' }));
    unmount();
    const open = mock(() => {});
    renderHeader(meeting({}), open);
    fireEvent.click(screen.getByRole('button', { name: 'Open in Calendar' }));
    expect(open).toHaveBeenCalledTimes(1);
  });
});
