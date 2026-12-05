import { afterEach, describe, expect, it } from 'bun:test';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation } from '../../../api/clients/chat';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { HistoryVisibilitySetting } from '../HistoryVisibilitySetting';

const AT = '2026-12-05T09:00:00.000Z';

function conv(over: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c-setting',
    kind: 'channel',
    name: 'Product Team',
    description: '',
    peer: null,
    hasExternalGuests: false,
    isExternal: false,
    createdBy: 'u-owner',
    memberCount: 3,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: AT,
    lastMessage: null,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    archivedBy: null,
    hiddenThroughSeq: null,
    historyVisibleToNewMembers: true,
    ...over,
  };
}

function runtimeRecording(requests: TransportRequest[]): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return { ...conv(), historyVisibleToNewMembers: false } as T;
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(null, { status: 200 }),
    },
    setActingUser() {},
    resetDemo() {},
  };
}

function wrap(runtime: RuntimeHandle, ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <TooltipProvider>{ui}</TooltipProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
});

/** Base UI marks a disabled switch with data attributes rather than the native attribute alone. */
function isDisabled(el: HTMLElement): boolean {
  return el.hasAttribute('disabled') || el.hasAttribute('data-disabled') || el.getAttribute('aria-disabled') === 'true';
}

describe('group info history switch (W2-13)', () => {
  it('lets an owner or admin flip it, and sends the PATCH to the settings route', async () => {
    const requests: TransportRequest[] = [];
    render(wrap(runtimeRecording(requests), <HistoryVisibilitySetting conversation={conv()} canEdit />));
    const toggle = screen.getByRole('switch', { name: 'New members can see chat history' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(isDisabled(toggle)).toBe(false);

    await userEvent.click(toggle);
    await waitFor(() => expect(requests.length).toBe(1));
    expect(requests[0].method).toBe('PATCH');
    expect(requests[0].path).toBe('/v1/conversations/c-setting/settings');
    expect(requests[0].body).toEqual({ historyVisibleToNewMembers: false });
  });

  it('shows the state read-only to a plain member', () => {
    const requests: TransportRequest[] = [];
    render(
      wrap(
        runtimeRecording(requests),
        <HistoryVisibilitySetting conversation={conv({ historyVisibleToNewMembers: false })} canEdit={false} />
      )
    );
    const toggle = screen.getByRole('switch', { name: 'New members can see chat history' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(isDisabled(toggle)).toBe(true);
  });
});
