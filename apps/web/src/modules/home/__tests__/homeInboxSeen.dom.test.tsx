import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { expectAbsent } from '../../../test/expectAbsent';
import { HomeInbox } from '../HomeInbox';
import type { InboxItem } from '../useHomeInbox';

afterEach(() => cleanup());

const dm = (version: string, title: string, unread: boolean): InboxItem => ({
  id: 'chat-c1',
  version,
  kind: 'dm',
  user: null,
  initials: 'AB',
  title,
  sender: 'Ana Budi',
  where: 'Direct message',
  when: '09:12',
  sortAt: 1,
  unread,
  body: title,
  subject: null,
  app: 'Chat',
  open: () => {},
  setRead: () => {},
});

function view(items: InboxItem[]) {
  return (
    <TooltipProvider>
      <HomeInbox approvals={[]} items={items} getUser={() => { throw new Error('unused'); }} onOpenApproval={() => {}} onDecide={() => {}} />
    </TooltipProvider>
  );
}

describe('Home inbox read state', () => {
  it('shows a new message in an already opened chat as unread again', async () => {
    const { rerender } = render(view([dm('m1', 'First message', true)]));
    expect(screen.getByText('Unread:', { exact: false })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /First message/ }));
    await userEvent.keyboard('{Escape}');
    expectAbsent(screen.queryByText('Unread:', { exact: false }));

    rerender(view([dm('m2', 'Second message', true)]));
    expect(screen.getByText('Unread:', { exact: false })).toBeTruthy();
  });

  it('keeps the row read when a message lands while its chat is open in the peek', async () => {
    const { rerender } = render(view([dm('m1', 'First message', true)]));
    await userEvent.click(screen.getByRole('button', { name: /First message/ }));
    rerender(view([dm('m2', 'Second message', true)]));
    await userEvent.keyboard('{Escape}');
    expectAbsent(screen.queryByText('Unread:', { exact: false }));
  });
});
