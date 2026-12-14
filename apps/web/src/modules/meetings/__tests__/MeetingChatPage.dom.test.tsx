import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { AchillesProvider } from '../../../store/AchillesContext';
import { MeetingsModule } from '../MeetingsModule';
import { createDemoRuntime } from '../../../demo';
import { createCallMeeting } from '../../../demo/callsMeeting';
import orgFixture from '../../../demo/fixtures/org.json';
import { DemoStore } from '../../../demo/store';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  JORDAN_NAME,
  createMeetingViaApi,
  dataSourceForUser,
  expectEveryButtonNamed,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  stubMatchMedia,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

const FIXTURE_NOTES_MEETING_ID = 'a7ea9f50-e6c1-59e6-8e0c-838577f3c4bb';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

function bar(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-controls]');
  if (!element) throw new Error('the control bar is not rendered');
  return element;
}

async function openMeeting(title: string, demo = createDemoRuntime()) {
  const created = await createMeetingViaApi(demo, ALEX_ID, {
    title,
    kind: 'instant',
    participantIds: [JORDAN_ID],
    isLobbyEnabled: false,
  });
  setActiveMeetingId(created.id);
  mountMeetingsPage(demo, ALEX_ID);
  expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
  return { demo, created };
}

/**
 * Mounts the meetings page like the harness, but keeps the runtime so the test can connect the
 * socket (the app shell does this via NotificationSyncBridge, which the harness does not mount).
 */
function mountPageWithSocket(demo: ReturnType<typeof createDemoRuntime>) {
  demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    demo
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <div className="flex h-screen">
              <MeetingsSidebarSection />
              <div className="flex-1">
                <MeetingsModule />
              </div>
            </div>
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return runtime;
}

/** Joins the meeting (the composer only opens once it is live) and waits for the session. */
async function joinMeeting(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Join meeting' }));
  expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
}

async function postMessageAs(
  demo: ReturnType<typeof createDemoRuntime>,
  userId: string,
  meetingId: string,
  key: string,
  body: string
): Promise<Response> {
  demo.fetch.setActingUser(userId);
  return demo.fetch(`/v1/meetings/${meetingId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ body }),
  });
}

describe('meeting chat panel on the page', () => {
  it('the Chat button is in the right zone, opens the panel, Enter sends, and closing returns focus', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': true, '(pointer: fine)': true });
    try {
      const user = userEvent.setup();
      const { demo, created } = await openMeeting('Chat Panel Send');
      await joinMeeting(user);

      const chatButton = within(bar()).getByRole('button', { name: 'Chat' });
      expect(chatButton.getAttribute('aria-pressed')).toBe('false');

      await user.click(chatButton);
      expect(await screen.findByRole('button', { name: 'Close chat' })).toBeTruthy();
      expect(chatButton.getAttribute('aria-pressed')).toBe('true');

      await waitFor(() => expect(screen.getByLabelText('Message')).toBeTruthy(), ASYNC_FIND_TIMEOUT);
      const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
      // A fine pointer goes straight to the box on open.
      await waitFor(() => expect(document.activeElement).toBe(box), ASYNC_FIND_TIMEOUT);

      await user.type(box, 'hello from panel{Enter}');
      expect(await screen.findByText('hello from panel')).toBeTruthy();
      expect(box.value).toBe('');

      demo.fetch.setActingUser(ALEX_ID);
      const listRes = await demo.fetch(`/v1/meetings/${created.id}/messages`);
      const page = (await listRes.json()) as { data: { body: string }[] };
      expect(page.data.map((m) => m.body)).toContain('hello from panel');

      const aside = screen.getByRole('button', { name: 'Close chat' }).closest('aside');
      if (!aside) throw new Error('the desktop side panel is not rendered');
      expectEveryButtonNamed(aside);
      expectEveryButtonNamed(bar());

      await user.click(screen.getByRole('button', { name: 'Close chat' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Close chat' })).toBeNull());
      expect(document.activeElement).toBe(chatButton);

      // Reopen (focus lands in the box again), then Escape closes and returns focus.
      await user.click(chatButton);
      expect(await screen.findByRole('button', { name: 'Close chat' })).toBeTruthy();
      const reopenedBox = screen.getByLabelText('Message');
      await waitFor(() => expect(document.activeElement).toBe(reopenedBox), ASYNC_FIND_TIMEOUT);
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Close chat' })).toBeNull());
      expect(document.activeElement).toBe(chatButton);
    } finally {
      restore();
    }
  }, 20000);

  it('Participants close button and Escape return focus to the Participants button', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      await openMeeting('Participants Focus');

      const participantsButton = within(bar()).getByRole('button', { name: 'Participants' });
      await user.click(await screen.findByRole('button', { name: 'Close participants' }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Close participants' })).toBeNull()
      );
      expect(document.activeElement).toBe(participantsButton);

      await user.click(participantsButton);
      expect(await screen.findByRole('button', { name: 'Close participants' })).toBeTruthy();
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Close participants' })).toBeNull()
      );
      expect(document.activeElement).toBe(participantsButton);
    } finally {
      restore();
    }
  }, 20000);

  it('Notes close returns focus to the Notes button', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      setActiveMeetingId(FIXTURE_NOTES_MEETING_ID);
      mountMeetingsPage(demo, ALEX_ID);
      expect(await screen.findByRole('button', { name: 'Close notes' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

      await user.click(screen.getByRole('button', { name: 'Close notes' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Close notes' })).toBeNull());
      expect(document.activeElement).toBe(within(bar()).getByRole('button', { name: 'Notes' }));
    } finally {
      restore();
    }
  }, 20000);

  it('in the phone sheet the live region is inside the dialog and announces only peer messages', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': false, '(pointer: fine)': false });
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createMeetingViaApi(demo, ALEX_ID, {
        title: 'Chat Sheet Announce',
        kind: 'instant',
        participantIds: [JORDAN_ID],
        isLobbyEnabled: false,
      });
      setActiveMeetingId(created.id);
      const runtime = mountPageWithSocket(demo);
      expect(await screen.findByRole('heading', { name: 'Chat Sheet Announce' })).toBeTruthy();
      await act(async () => {
        runtime.ws?.connect();
      });
      await joinMeeting(user);

      const chatButton = within(bar()).getByRole('button', { name: 'Chat' });
      await user.click(chatButton);
      const dialog = await screen.findByRole('dialog');
      await waitFor(() => expect(within(dialog).getByLabelText('Message')).toBeTruthy(), ASYNC_FIND_TIMEOUT);
      const box = within(dialog).getByLabelText('Message') as HTMLTextAreaElement;

      const region = dialog.querySelector('[aria-live="polite"]');
      expect(region).toBeTruthy();

      const postRes = await postMessageAs(demo, JORDAN_ID, created.id, 'peer-key-1', 'peer hello');
      expect(postRes.status).toBe(201);
      await waitFor(() => expect(region?.textContent).toBe(`${JORDAN_NAME}: peer hello`), {
        timeout: 8000,
      });

      // fireEvent, not user.type: a synthetic pointer-up crashes vaul's drag release in this DOM.
      demo.fetch.setActingUser(ALEX_ID);
      fireEvent.change(box, { target: { value: 'my reply' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(await within(dialog).findByText('my reply')).toBeTruthy();
      expect(region?.textContent).toBe(`${JORDAN_NAME}: peer hello`);
      expect(region?.textContent).not.toContain('my reply');

      // Escape focus-return for the sheet is covered by MeetingSidePanel.dom.test.tsx; closing
      // the vaul sheet at page level never finishes its exit animation in this DOM.
      runtime.ws?.disconnect();
    } finally {
      restore();
    }
  }, 25000);

  it('the host turns chat back on from the panel', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const { demo, created } = await openMeeting('Host Panel Toggle');
      await joinMeeting(user);

      await user.click(within(bar()).getByRole('button', { name: 'Chat' }));
      expect(await screen.findByRole('button', { name: 'Close chat' })).toBeTruthy();
      await waitFor(() => expect(screen.getByLabelText('Message')).toBeTruthy(), ASYNC_FIND_TIMEOUT);

      await user.click(within(bar()).getByRole('button', { name: 'Host controls' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Turn off chat' }));

      expect(await screen.findByText('Chat is off for everyone else.')).toBeTruthy();
      const turnOn = await screen.findByRole('button', { name: 'Turn on' });
      // The host box stays writable while chat is off for everyone else.
      expect((screen.getByLabelText('Message') as HTMLTextAreaElement).readOnly).toBe(false);

      await user.click(turnOn);
      await waitFor(async () => {
        demo.fetch.setActingUser(ALEX_ID);
        const res = await demo.fetch(`/v1/meetings/${created.id}`);
        const detail = (await res.json()) as MeetingDetail;
        expect(detail.isChatEnabled).toBe(true);
      });
      await waitFor(() =>
        expect(screen.queryByText('Chat is off for everyone else.')).toBeNull()
      );
    } finally {
      restore();
    }
  }, 20000);

  it('a call has no Chat button and a chat choice from another meeting opens no panel on it', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const store = new DemoStore();
      const demo = createDemoRuntime(store);

      // The call's meeting is listed for a caller who belongs to its conversation, so the call
      // is created (with a real DM conversation) before the page mounts and lists meetings.
      demo.fetch.setActingUser(ALEX_ID);
      const convRes = await demo.fetch('/v1/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'dm', userId: JORDAN_ID }),
      });
      expect([200, 201]).toContain(convRes.status);
      const conversation = (await convRes.json()) as { id: string };
      const call = createCallMeeting(
        store,
        { orgId: orgFixture.id, userId: ALEX_ID },
        conversation.id,
        'Choice Call',
        [{ orgId: orgFixture.id, userId: JORDAN_ID }],
        false
      );

      const created = await createMeetingViaApi(demo, ALEX_ID, {
        title: 'Choice Source',
        kind: 'instant',
        participantIds: [JORDAN_ID],
        isLobbyEnabled: false,
      });
      setActiveMeetingId(created.id);
      mountMeetingsPage(demo, ALEX_ID);
      expect(await screen.findByRole('heading', { name: 'Choice Source' })).toBeTruthy();

      await user.click(within(bar()).getByRole('button', { name: 'Chat' }));
      expect(await screen.findByRole('button', { name: 'Close chat' })).toBeTruthy();

      setActiveMeetingId(call.id);

      expect(await screen.findByRole('heading', { name: 'Choice Call' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      expect(within(bar()).queryByRole('button', { name: 'Chat' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Close chat' })).toBeNull();
    } finally {
      restore();
    }
  }, 25000);
});
