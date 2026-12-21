// Every place that names a message by its text names a voice message by its length, with the mic.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Message } from '../../../api/clients/chat';
import { chatKeys, useChatQueryClient } from '../../../api/queries/chatKeys';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import { inboxBody } from '../../home/useHomeInbox';
import { BuzzBanner } from '../BuzzBanner';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { DetailsPins } from '../DetailsPins';
import { ChatSyncProvider } from '../state/useChat';

afterEach(() => {
  cleanup();
  act(() => resetAllStores());
});

const VOICE = 'Sent a file: Voice message 0.14.m4a';

describe('the chat list', () => {
  it('shows a voice message by its length, with the mic', async () => {
    const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, createDemoRuntime());
    let seed = (_voice: string) => {};
    const Probe: React.FC = () => {
      const client = useChatQueryClient();
      const epoch = useSessionEpoch();
      seed = (voice) => {
        client.setQueryData<Conversation[]>(chatKeys.conversations(epoch), (list = []) =>
          list.map((c, i) =>
            i === 0 && c.lastMessage
              ? { ...c, lastMessage: { ...c.lastMessage, senderId: 'someone-else', body: '', attachmentPreview: voice } }
              : c
          )
        );
      };
      return null;
    };
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/chat', search: '' }}>
            <ChatSyncProvider selfUserId={usersFixture[0].id}>
              <Probe />
              <ChatSidebarSection />
            </ChatSyncProvider>
          </SessionGate>
        </TooltipProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.queryAllByRole('button').length).toBeGreaterThan(2));
    // The list may refetch once after mounting; seed again until the row shows the voice message.
    await waitFor(() => {
      act(() => seed(VOICE));
      expect(screen.getAllByText(/Voice message · 0:14/).length).toBe(1);
    });
    expectAbsent(screen.queryByText(/Voice message 0\.14/));
  });
});

describe('a pin', () => {
  const pin = (over: Partial<Message>) =>
    ({ id: 'p1', senderId: 'u1', body: '', createdAt: '2026-12-04T09:10:00.000Z', attachments: [], ...over }) as unknown as Message;
  const show = (pins: Message[]) =>
    render(<DetailsPins pins={pins} nameOf={() => 'Jordan'} timeZone="UTC" />);

  it('names a voice message by its length', () => {
    show([pin({ attachments: [{ filename: 'Voice message 0.14.m4a', contentType: 'audio/mp4' }] as Message['attachments'] })]);
    expect(screen.getByRole('button').textContent).toContain('Voice message · 0:14');
  });

  it('keeps "Attachment" for every other file', () => {
    show([pin({ attachments: [{ filename: 'plan.pdf', contentType: 'application/pdf' }] as Message['attachments'] })]);
    const text = screen.getByRole('button').textContent ?? '';
    expect(text).toContain('Attachment');
    expect(text).not.toContain('plan.pdf');
  });
});

describe('the buzz banner', () => {
  const buzz = { buzzId: 'b1', conversationId: 'c1', messageId: 'm1', senderId: 'u1', preview: null, createdAt: '2026-12-04T09:10:00.000Z' };

  it('names a voice buzz by its length, though the server preview is empty', () => {
    render(
      <BuzzBanner
        pending={[buzz]}
        nameOf={() => 'Alex Morgan'}
        onView={() => {}}
        onAcknowledge={() => {}}
        attachmentPreviewOf={() => VOICE}
      />
    );
    expect(screen.getByTestId('buzz-banner-row').textContent).toContain('Alex Morgan · Voice message · 0:14');
  });

  it('still says "Urgent message" when nothing is known', () => {
    render(<BuzzBanner pending={[buzz]} nameOf={() => 'Alex Morgan'} onView={() => {}} onAcknowledge={() => {}} />);
    expect(screen.getByTestId('buzz-banner-row').textContent).toContain('Urgent message');
  });
});

describe('the Home inbox', () => {
  it('names a voice message by its length', () => {
    expect(inboxBody({ body: '', attachmentPreview: VOICE })).toBe('Voice message · 0:14');
    expect(inboxBody({ body: 'See you', attachmentPreview: VOICE })).toBe('See you');
    expect(inboxBody({ body: '', attachmentPreview: null })).toBe('Sent an attachment');
  });
});
