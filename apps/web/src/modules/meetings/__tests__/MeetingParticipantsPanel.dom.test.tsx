import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MediaConnectionState, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { expectAbsent } from '../../../test/expectAbsent';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import usersFixture from '../../../demo/fixtures/users.json';
import { MeetingParticipantsPanel } from '../MeetingParticipantsPanel';

afterEach(() => {
  cleanup();
  resetAllStores();
});

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const MAYA_ID = usersFixture[2].id;
const getUserById = (id: string) => usersFixture.find((u) => u.id === id) as unknown as UserProfile;

function meeting(over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: 'm-1',
    kind: 'instant',
    status: 'live',
    title: 'Roadmap review',
    hostId: ALEX_ID,
    calendarEventId: null,
    conversationId: null,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: null,
    endedAt: null,
    endReason: null,
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:00:00.000Z',
    participants: [
      { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: true },
      { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: false },
    ],
    ...over,
  } as MeetingDetail;
}

function panel(
  m: MeetingDetail,
  props: {
    isHost: boolean;
    onAddPeople?: () => void;
    onOpenCalendarEvent?: () => void;
    snapshot?: MediaSessionSnapshot | null;
  }
) {
  return render(
    <MeetingParticipantsPanel
      meeting={m}
      isHost={props.isHost}
      isBusy={false}
      snapshot={props.snapshot ?? null}
      getUserById={getUserById}
      onAdmit={() => {}}
      onDeny={() => {}}
      onMute={() => {}}
      onRemove={() => {}}
      onAddPeople={props.onAddPeople}
      onOpenCalendarEvent={props.onOpenCalendarEvent}
    />
  );
}

describe('MeetingParticipantsPanel add people', () => {
  it('shows Add people to the host of a live instant meeting, and calls it', () => {
    const onAddPeople = mock(() => {});
    panel(meeting(), { isHost: true, onAddPeople });
    fireEvent.click(screen.getByRole('button', { name: 'Add people' }));
    expect(onAddPeople).toHaveBeenCalledTimes(1);
  });

  it('shows no Add people button to a participant who is not the host', () => {
    panel(meeting(), { isHost: false, onAddPeople: () => {} });
    expectAbsent(screen.queryByRole('button', { name: 'Add people' }));
  });

  it('hides Add people for an ended meeting, a call and a meeting with no add handler', () => {
    panel(meeting({ status: 'ended' }), { isHost: true, onAddPeople: () => {} });
    expectAbsent(screen.queryByRole('button', { name: 'Add people' }));
    cleanup();
    panel(meeting({ kind: 'call' }), { isHost: true, onAddPeople: () => {} });
    expectAbsent(screen.queryByRole('button', { name: 'Add people' }));
    cleanup();
    panel(meeting(), { isHost: true });
    expectAbsent(screen.queryByRole('button', { name: 'Add people' }));
  });

  it('swaps the button for a calendar hint on a calendar-linked meeting, and opens the event', () => {
    const onOpenCalendarEvent = mock(() => {});
    panel(meeting({ calendarEventId: 'ev-1' }), { isHost: true, onAddPeople: () => {}, onOpenCalendarEvent });
    expectAbsent(screen.queryByRole('button', { name: 'Add people' }));
    expect(screen.getByText('Add people from the calendar event')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open event' }));
    expect(onOpenCalendarEvent).toHaveBeenCalledTimes(1);
  });

  it('shows no calendar hint to a participant who is not the host', () => {
    panel(meeting({ calendarEventId: 'ev-1' }), { isHost: false, onAddPeople: () => {} });
    expectAbsent(screen.queryByText('Add people from the calendar event'));
  });
});

describe('MeetingParticipantsPanel roster status', () => {
  it('reads a host who has not joined as "Not joined", and other rows as "Invited" until connected', () => {
    panel(
      meeting({
        participants: [
          { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: false },
          { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: false },
        ],
      }),
      { isHost: true, onAddPeople: () => {} }
    );
    expect(screen.getByText('Not joined')).toBeTruthy();
    expect(screen.getByText('Invited')).toBeTruthy();
    expectAbsent(screen.queryByText('Connected'));
  });

  it('reads a connected row as "Connected", whatever the role', () => {
    panel(meeting(), { isHost: true, onAddPeople: () => {} });
    expect(screen.getByText('Connected')).toBeTruthy();
    expectAbsent(screen.queryByText('Not joined'));
  });
});

function roomSnapshot(
  connection: MediaConnectionState,
  userIds: string[],
  qualityByUserId: Record<string, 'poor' | 'lost'> = {}
): MediaSessionSnapshot {
  return {
    connection,
    participants: userIds.map((userId, i) => ({
      identity: `p-${userId}`,
      userId,
      isLocal: i === 0,
      micOn: false,
      cameraOn: false,
      screenSharing: false,
      screenShareAudioOn: false,
      isSpeaking: false,
      handRaised: false,
      connectionQuality: qualityByUserId[userId],
    })),
    reactions: [],
    mutedByHost: false,
    disconnectReason: null,
  };
}

function statusOf(name: string): string | null {
  const row = screen.getByText(name, { exact: false }).parentElement;
  return row?.querySelector('p.text-xs')?.textContent ?? null;
}

describe('MeetingParticipantsPanel presence', () => {
  const jordan = getUserById(JORDAN_ID).name;

  it('shows a person in the host\'s room as Connected before the meeting detail catches up', () => {
    panel(meeting(), { isHost: true, snapshot: roomSnapshot('connected', [ALEX_ID, JORDAN_ID]) });
    expect(statusOf(jordan)).toBe('Connected');
    expectAbsent(screen.queryByText('Invited'));
  });

  it('shows a person who left the host\'s room as Invited before the meeting detail catches up', () => {
    const m = meeting({
      participants: [
        { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: true },
        { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: true },
      ],
    } as Partial<MeetingDetail>);
    panel(m, { isHost: true, snapshot: roomSnapshot('connected', [ALEX_ID]) });
    expect(statusOf(jordan)).toBe('Invited');
  });

  it('shows a host who left the viewer\'s room as Not joined before the meeting detail catches up', () => {
    panel(meeting(), { isHost: false, snapshot: roomSnapshot('connected', [JORDAN_ID]) });
    expect(statusOf(getUserById(ALEX_ID).name)).toBe('Not joined');
  });

  it('uses the meeting detail while the host\'s room is not connected', () => {
    panel(meeting(), { isHost: true, snapshot: roomSnapshot('reconnecting', [ALEX_ID, JORDAN_ID]) });
    expect(statusOf(jordan)).toBe('Invited');
  });
});

describe('MeetingParticipantsPanel connection quality', () => {
  const jordan = getUserById(JORDAN_ID).name;

  it('shows a poor connection mark for another person in their row, quietly', () => {
    panel(meeting(), {
      isHost: true,
      snapshot: roomSnapshot('connected', [ALEX_ID, JORDAN_ID], { [JORDAN_ID]: 'poor' }),
    });
    const badge = screen.getByText('Poor connection').parentElement;
    expect(badge).toBeTruthy();
    expect(badge?.getAttribute('aria-live')).toBeNull();
  });

  it('shows your own lost connection in your row, announced politely', () => {
    panel(meeting(), {
      isHost: true,
      snapshot: roomSnapshot('connected', [ALEX_ID, JORDAN_ID], { [ALEX_ID]: 'lost' }),
    });
    const badge = screen.getByText('Connection lost').parentElement;
    expect(badge?.getAttribute('aria-live')).toBe('polite');
  });

  it('shows your own lost mark in your row while you are reconnecting, and clears it after', () => {
    panel(meeting(), {
      isHost: true,
      snapshot: roomSnapshot('reconnecting', [ALEX_ID, JORDAN_ID], { [ALEX_ID]: 'lost' }),
    });
    expect(screen.getByText('Connection lost').parentElement?.getAttribute('aria-live')).toBe('polite');
    cleanup();
    panel(meeting(), {
      isHost: true,
      snapshot: roomSnapshot('connected', [ALEX_ID, JORDAN_ID]),
    });
    expectAbsent(screen.queryByText('Connection lost'));
  });

  it('keeps a dropped person in the list with Connection lost while held, then clears it', () => {
    panel(meeting(), {
      isHost: true,
      snapshot: roomSnapshot('connected', [ALEX_ID, JORDAN_ID], { [JORDAN_ID]: 'lost' }),
    });
    expect(screen.getByText('Connection lost')).toBeTruthy();
    expect(statusOf(jordan)).toBe('Connected');
    cleanup();
    panel(meeting(), {
      isHost: true,
      snapshot: roomSnapshot('connected', [ALEX_ID]),
    });
    expectAbsent(screen.queryByText('Connection lost'));
    expect(statusOf(jordan)).toBe('Left');
  });

  it('shows no mark when no connection quality is reported', () => {
    panel(meeting(), { isHost: true, snapshot: roomSnapshot('connected', [ALEX_ID, JORDAN_ID]) });
    expectAbsent(screen.queryByText('Poor connection'));
    expectAbsent(screen.queryByText('Your connection is poor'));
    expect(screen.queryByText(jordan, { exact: false })).toBeTruthy();
  });
});

describe('MeetingParticipantsPanel live and ended labels', () => {
  const jordan = getUserById(JORDAN_ID).name;
  const maya = getUserById(MAYA_ID).name;
  const alex = getUserById(ALEX_ID).name;

  function threePerson(over: Partial<MeetingDetail> = {}): MeetingDetail {
    return meeting({
      participants: [
        { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: true },
        { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: true },
        { userId: MAYA_ID, role: 'participant', admissionState: 'admitted', isConnected: false },
      ],
      ...over,
    } as Partial<MeetingDetail>);
  }

  function element(m: MeetingDetail, snapshot: MediaSessionSnapshot | null) {
    return (
      <MeetingParticipantsPanel
        meeting={m}
        isHost
        isBusy={false}
        snapshot={snapshot}
        getUserById={getUserById}
        onAdmit={() => {}}
        onDeny={() => {}}
        onMute={() => {}}
        onRemove={() => {}}
      />
    );
  }

  it('live: in the room reads Connected, gone after being in reads Left, never in reads Invited', () => {
    const m = threePerson();
    const view = render(element(m, roomSnapshot('connected', [ALEX_ID, JORDAN_ID])));
    expect(statusOf(jordan)).toBe('Connected');
    expect(statusOf(maya)).toBe('Invited');
    // Unmounting and remounting the panel (switching to Chat and back) keeps "Left" for Jordan.
    view.unmount();
    render(element(m, roomSnapshot('connected', [ALEX_ID])));
    expect(statusOf(jordan)).toBe('Left');
    expect(statusOf(maya)).toBe('Invited');
  });

  it('live heading counts who is in the call against who was invited', () => {
    panel(threePerson(), { isHost: true });
    expect(screen.getByText('In call (2) · 3 invited')).toBeTruthy();
  });

  it('ended meeting shows no Not joined or Invited line for anyone', () => {
    panel(
      threePerson({
        status: 'ended',
        participants: [
          { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: false },
          { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: false },
          { userId: MAYA_ID, role: 'participant', admissionState: 'admitted', isConnected: true },
        ],
      } as Partial<MeetingDetail>),
      { isHost: true }
    );
    expectAbsent(screen.queryByText('Not joined'));
    expectAbsent(screen.queryByText('Invited'));
    expect(statusOf(alex)).toBeNull();
    expect(statusOf(jordan)).toBeNull();
    expect(statusOf(maya)).toBeNull();
    expect(screen.getByText('Participants (3)')).toBeTruthy();
  });
});
