import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation } from '../../../api/clients/chat';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { CallsContext, idleCallsValue, type CallsValue } from '../../calls/callsContext';
import { initialCallState } from '../../calls/state/callRing';
import type { UserProfile } from '../../../types/achilles';
import { ConversationHeader } from '../ConversationHeader';

const ALEX = '0193b2c4-0000-7000-8000-00000000a001';
const USERS_BY_ID = new Map<string, UserProfile>();
const ACTIVE_CALL_ID = '0193c1a0-0000-7000-8000-00000000c499';

afterEach(() => {
  cleanup();
});

function conv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id: 'c-call-1', kind: 'channel', name: 'Platform launch', description: '', peer: null, hasExternalGuests: false,
    memberCount: 3, lastSeq: 0, lastReadSeq: 0, unreadCount: 0, lastMessageAt: at, lastMessage: null,
    createdAt: at, updatedAt: at, archivedAt: null, archivedBy: null, activeCall: null, isExternal: false, ...over,
  } as Conversation;
}

function callsValue(over: Partial<CallsValue> = {}): CallsValue {
  return {
    ...idleCallsValue,
    available: true,
    state: { ...initialCallState, ownedCallIds: [], audioOnlyCallIds: [], rejoinRequest: null },
    start: mock(async () => null),
    accept: mock(async () => null),
    ...over,
  } as CallsValue;
}

function renderHeader(conversation: Conversation, calls: CallsValue) {
  return render(
    <TooltipProvider>
      <CallsContext.Provider value={calls}>
        <ConversationHeader
          conversation={conversation}
          usersById={USERS_BY_ID}
          onBack={() => {}}
          onOpenGroupInfo={() => {}}
          members={[]}
          membersLoaded
          currentUserId={ALEX}
        />
      </CallsContext.Provider>
    </TooltipProvider>
  );
}

describe('call buttons in the chat header', () => {
  it('shows audio and video call buttons in an in-org group and in an in-org DM', () => {
    const { unmount } = renderHeader(conv(), callsValue());
    expect(screen.getByRole('button', { name: 'Start audio call' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start video call' })).toBeTruthy();
    unmount();

    renderHeader(conv({ kind: 'dm', name: null, peer: null } as Partial<Conversation>), callsValue());
    expect(screen.getByRole('button', { name: 'Start audio call' })).toBeTruthy();
  });

  it('starts an audio or a video call in the conversation', () => {
    const calls = callsValue();
    renderHeader(conv(), calls);
    fireEvent.click(screen.getByRole('button', { name: 'Start video call' }));
    expect(calls.start).toHaveBeenCalledWith('c-call-1', 'video');
  });

  it('offers the buttons in an external DM and in an external group', () => {
    const extDm = callsValue();
    const { unmount } = renderHeader(conv({ kind: 'ext_dm', isExternal: true } as Partial<Conversation>), extDm);
    fireEvent.click(screen.getByRole('button', { name: 'Start audio call' }));
    expect(extDm.start).toHaveBeenCalledWith('c-call-1', 'audio');
    unmount();

    renderHeader(conv({ isExternal: true }), callsValue());
    expect(screen.getByRole('button', { name: 'Start audio call' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Start video call' })).toBeDefined();
  });

  it('hides the buttons on a door without calls', () => {
    renderHeader(conv(), callsValue({ available: false }));
    expectAbsent(screen.queryByRole('button', { name: 'Start audio call' }));
  });

  it('disables the buttons while this tab is busy with a call', () => {
    renderHeader(conv(), callsValue({ state: { ...callsValue().state, phase: 'live', call: null } }));
    expect((screen.getByRole('button', { name: 'Start audio call' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows Join call for a live call this user has not joined, and accepts it', () => {
    const calls = callsValue();
    renderHeader(
      conv({
        activeCall: {
          id: ACTIVE_CALL_ID, initiatorId: ALEX, isRingingGroup: true, isSilent: false, joinedCount: 4,
          mediaKind: 'audio', meetingId: 'm', myState: null, ringExpiresAt: null, scope: 'group', state: 'active',
        },
      }),
      calls
    );
    fireEvent.click(screen.getByRole('button', { name: 'Join call' }));
    expect(calls.accept).toHaveBeenCalledWith(ACTIVE_CALL_ID);
  });

  it('hides Join call once the user has joined', () => {
    renderHeader(
      conv({
        activeCall: {
          id: ACTIVE_CALL_ID, initiatorId: ALEX, isRingingGroup: true, isSilent: false, joinedCount: 4,
          mediaKind: 'audio', meetingId: 'm', myState: 'joined', ringExpiresAt: null, scope: 'group', state: 'active',
        },
      }),
      callsValue()
    );
    expectAbsent(screen.queryByRole('button', { name: 'Join call' }));
  });
});
