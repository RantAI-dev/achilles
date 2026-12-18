import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { ChatModule } from '../../../chat/ChatModule';
import { chatNav } from '../../../chat/state/chatNav';
import { ChatSyncProvider } from '../../../chat/state/useChat';
import { getChatMessageFocusSnapshot, requestChatMessageFocus } from '../../../chat/state/chatMessageNav';
import { MeetingNotesPanel } from '../../../meetings/MeetingNotesPanel';
import { getMeetingActionFocusSnapshot, requestMeetingActionFocus } from '../../../meetings/state/meetingActionFocus';
import type { MeetingActionItem } from '../../../../types/achilles';
import { Providers } from '../../connectedWork/__tests__/harness';

const PRODUCT_TEAM_ID = '6a88a4ca-4c60-5e81-9089-5dd04144f953';

function ChatHost() {
  const app = useAchilles();
  useEffect(() => {
    chatNav.setActiveConversationId(PRODUCT_TEAM_ID);
  }, []);
  return (
    <ChatSyncProvider selfUserId={app.currentUser.id}>
      <div className="flex h-screen">
        <ChatModule />
      </div>
    </ChatSyncProvider>
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
  window.history.replaceState(null, '', '/chat');
});

afterEach(() => cleanup());

describe('Work source exact navigation bridges', () => {
  it('jumps to and highlights an exact Chat message once its conversation is active', async () => {
    render(
      <Providers>
        <ChatHost />
      </Providers>,
    );
    const text = await screen.findByText(/Morning team!/);
    const row = text.closest<HTMLElement>('[data-message-id]')!;
    const messageId = row.getAttribute('data-message-id')!;
    act(() => {
      requestChatMessageFocus(PRODUCT_TEAM_ID, messageId);
    });
    await waitFor(() => {
      const target = document.querySelector(`[data-message-id="${messageId}"]`);
      expect(target?.querySelector('[class*="ring-primary/60"]')).toBeTruthy();
    });
    await waitFor(() => expect(getChatMessageFocusSnapshot()).toBeNull());
  }, 20000);

  it('opens and marks an exact meetings action item in the notes panel', async () => {
    const action: MeetingActionItem = {
      id: 'act-focus-1',
      title: 'Send launch recap',
      assigneeId: 'user-1',
      dueDate: '2026-12-04',
    };
    render(
      <Providers>
        <MeetingNotesPanel
          meetingId="mtg-focus-1"
          meetingTitle="Launch sync"
          isIdle={false}
          notes={{
            transcript: [],
            executiveSummary: 'Summary',
            keyDecisions: [],
            actionItems: [action],
          }}
          isGuest={false}
          getUserById={(id) => ({
            id,
            name: 'Ada Owner',
            initials: 'AO',
            role: '',
            orgRole: 'owner',
            departmentId: '',
            departmentName: '',
            email: id + '@test.local',
            timezone: 'UTC',
            workingHours: '',
            status: 'available',
            avatarColor: '#64748b',
          })}
        />
      </Providers>,
    );
    await screen.findByText('Send launch recap');
    act(() => {
      requestMeetingActionFocus('mtg-focus-1', action.id);
    });
    await waitFor(() => {
      const target = document.querySelector(`[data-meeting-action-id="${action.id}"]`);
      expect(target?.getAttribute('data-meeting-action-highlighted')).toBe('true');
    });
    await waitFor(() => expect(getMeetingActionFocusSnapshot()).toBeNull());
  }, 20000);
});
