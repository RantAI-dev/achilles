import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { expectAbsent } from '../../../test/expectAbsent';
import type { UserProfile } from '../../../types/achilles';
import usersFixture from '../../../demo/fixtures/users.json';
import { MeetingParticipantsPanel } from '../MeetingParticipantsPanel';

afterEach(cleanup);

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const TAYLOR_ID = usersFixture[7].id;
const getUserById = (id: string) => usersFixture.find((u) => u.id === id) as unknown as UserProfile;
const jordanName = getUserById(JORDAN_ID).name;
const taylorName = getUserById(TAYLOR_ID).name;

function meetingWithRejected(over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: 'm-1',
    kind: 'scheduled',
    status: 'live',
    title: 'Roadmap review',
    hostId: ALEX_ID,
    calendarEventId: 'ev-1',
    conversationId: null,
    isLobbyEnabled: true,
    isLocked: false,
    startedAt: null,
    endedAt: null,
    endReason: null,
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:00:00.000Z',
    participants: [
      { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: true },
      { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: true },
      { userId: TAYLOR_ID, role: 'participant', admissionState: 'rejected', isConnected: false },
    ],
    ...over,
  } as MeetingDetail;
}

function panel(m: MeetingDetail, isHost: boolean, onAdmit: (userId: string) => void = () => {}) {
  return render(
    <MeetingParticipantsPanel
      meeting={m}
      isHost={isHost}
      isBusy={false}
      snapshot={null}
      getUserById={getUserById}
      onAdmit={onAdmit}
      onDeny={() => {}}
      onMute={() => {}}
      onRemove={() => {}}
    />
  );
}

describe('MeetingParticipantsPanel not let in', () => {
  it('shows rejected people to the host below the participants, and Let in admits them', () => {
    const onAdmit = mock((_userId: string) => {});
    panel(meetingWithRejected(), true, onAdmit);
    expect(screen.getByRole('heading', { name: 'Not let in' })).toBeTruthy();
    // Rejected people are not participants: the count stays at the seated two.
    expect(screen.getByRole('heading', { name: 'In call (2) · 2 invited' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `Let in ${taylorName}` }));
    expect(onAdmit).toHaveBeenCalledTimes(1);
    expect(onAdmit).toHaveBeenCalledWith(TAYLOR_ID);
  });

  it('shows the group on a calendar-linked meeting too, where there is no Add people', () => {
    panel(meetingWithRejected(), true);
    expect(screen.getByRole('button', { name: `Let in ${taylorName}` })).toBeTruthy();
    expect(screen.getByText(taylorName)).toBeTruthy();
    expect(screen.getByText(jordanName)).toBeTruthy();
  });

  it('shows nobody but the host the group', () => {
    panel(meetingWithRejected(), false);
    expectAbsent(screen.queryByRole('heading', { name: 'Not let in' }));
    expectAbsent(screen.queryByRole('button', { name: `Let in ${taylorName}` }));
    expectAbsent(screen.queryByText(taylorName));
  });

  it('hides the group on a closed meeting and in a call', () => {
    panel(meetingWithRejected({ status: 'ended' }), true);
    expectAbsent(screen.queryByRole('heading', { name: 'Not let in' }));
    cleanup();
    panel(meetingWithRejected({ kind: 'call' }), true);
    expectAbsent(screen.queryByRole('heading', { name: 'Not let in' }));
  });
});
