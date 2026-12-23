import { expectAbsent } from '../../../../../test/expectAbsent';
import { describe, expect, it } from 'bun:test';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { makeDetail, makeSummary, mountCopilot, ok, routesFor } from './harness';

async function openCopilot(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Work Copilot' }));
  return screen.findByLabelText('Ask Work Copilot');
}

async function ask(user: ReturnType<typeof userEvent.setup>, prompt: string) {
  const input = screen.getByLabelText('Ask Work Copilot') as HTMLInputElement;
  await user.clear(input);
  await user.type(input, prompt);
  await user.click(screen.getByRole('button', { name: 'Send command' }));
}

const phoneQuery = '(width < 48rem)';

function mockMatchMedia(matches: boolean) {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === phoneQuery ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

describe('API Work Copilot session and responsive UI', () => {
  it('clears the conversation and draft when the popover closes', async () => {
    const user = userEvent.setup();
    const mounted = mountCopilot(
      routesFor({
        items: [makeSummary()],
        extra: {
          [`GET /v1/work-items/${makeSummary().id}`]: () => ok(makeDetail()),
        },
      }),
    );
    await openCopilot(user);
    await ask(user, 'Create task Secret draft');
    expect((await screen.findByLabelText('Draft title') as HTMLInputElement).value).toBe(
      'Secret draft',
    );

    await user.click(screen.getByRole('button', { name: 'Close Copilot' }));
    expectAbsent(screen.queryByLabelText('Ask Work Copilot'));
    expectAbsent(screen.queryByLabelText('Draft title'));

    await openCopilot(user);
    expect(screen.getByRole('button', { name: 'Create task Review launch copy' })).toBeTruthy();
    expectAbsent(screen.queryByText('Create task Secret draft'));
    expect((screen.getByLabelText('Ask Work Copilot') as HTMLInputElement).value).toBe('');
    expectAbsent(screen.queryByLabelText('Draft title'));
    expect(mounted.calls.filter((call) => !call.key.startsWith('GET '))).toEqual([]);
  });

  it('uses a phone dialog at narrow widths and keeps the form usable', async () => {
    const user = userEvent.setup();
    const restore = mockMatchMedia(true);
    try {
      mountCopilot(routesFor({}));
      await user.click(screen.getByRole('button', { name: 'Work Copilot' }));
      const dialog = await screen.findByRole('dialog', { name: 'Work Copilot' });
      expect(dialog).toBeTruthy();
      expect(screen.getByLabelText('Ask Work Copilot')).toBeTruthy();
      await ask(user, 'Create task Phone draft');
      expect((await screen.findByLabelText('Draft title') as HTMLInputElement).value).toBe(
        'Phone draft',
      );
      await user.click(screen.getByRole('button', { name: 'Close dialog' }));
      await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    } finally {
      restore();
    }
  });

  it('refuses reject decisions through the fallback refusal path', async () => {
    const user = userEvent.setup();
    const mounted = mountCopilot(routesFor({}));
    await openCopilot(user);
    await ask(user, 'Tolak permintaan ini');
    expect(await screen.findByText(/can't approve, reject or confirm/i)).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Draft title'));
    expect(mounted.calls.filter((call) => !call.key.startsWith('GET '))).toEqual([]);
  });
});
