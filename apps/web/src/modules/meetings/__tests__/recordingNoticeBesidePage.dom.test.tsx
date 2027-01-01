// The recording notice that leaves the page behind it in use: it stays, takes no focus and is read out.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import type { RecordingConsentPrompt } from '../state/useMeetingSession';

afterEach(cleanup);

const promptWith = (leftOutUntilStay: boolean): RecordingConsentPrompt => ({
  recordingId: 'rec-1', reason: 'live_start', willEnableMic: false, willEnableCamera: false, screenShareStopped: false, leftOutUntilStay,
});

function openPage() {
  const calls = { stay: 0, leave: 0, sent: 0 };
  const chat = { isGone: false, isDisabled: false };
  const ui = (prompt: RecordingConsentPrompt | null) => (
    <>
      <button type="button">Microphone</button>
      <form onSubmit={(e) => { e.preventDefault(); calls.sent += 1; }}>
        {!chat.isGone && <input aria-label="Message" disabled={chat.isDisabled} />}
      </form>
      <RecordingConsentDialog
        prompt={prompt}
        onStay={() => { calls.stay += 1; }}
        onLeave={() => { calls.leave += 1; }}
      />
    </>
  );
  const view = render(ui(null));
  const show = async (prompt: RecordingConsentPrompt | null) => {
    view.rerender(ui(prompt));
    // The dialog moves the focus in the frame after it opens.
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  return { calls, chat, show, user: userEvent.setup() };
}

const field = () => screen.getByLabelText<HTMLInputElement>('Message');
const button = (name: string) => screen.getByRole('button', { name });
const isOpen = () => screen.queryByRole('button', { name: 'Stay' }) !== null;
const has = (el: Element) => document.activeElement === el;

describe('a notice that leaves the page in use', () => {
  it('stays until the person answers', async () => {
    const { calls, show, user } = openPage();
    await show(promptWith(true));
    await user.keyboard('{Escape}');
    await user.click(button('Microphone'));
    await user.click(document.body);
    await user.click(field());
    await user.keyboard('{Escape}');
    expect([isOpen(), calls.stay, calls.leave]).toEqual([true, 0, 0]);
    await user.click(button('Stay'));
    expect([calls.stay, calls.leave]).toEqual([1, 0]);
  });

  it('lets a press through to the page beside it, and takes the presses on itself', async () => {
    const { show } = openPage();
    const passesThrough = () => {
      const notice = screen.getByRole('alertdialog');
      return [notice.parentElement!, notice].map((el) => ['pointer-events-none', 'pointer-events-auto'].filter((name) => el.classList.contains(name)));
    };
    await show(promptWith(true));
    expect(passesThrough()).toEqual([['pointer-events-none'], ['pointer-events-auto']]);
    await show(promptWith(false));
    expect(passesThrough()[0]).toEqual([]);
  });

  it('leaves the focus with a person who is typing, as it opens, changes and closes', async () => {
    const { calls, show, user } = openPage();
    await user.click(field());
    await user.keyboard('hello ');
    await show(promptWith(true));
    expect(has(field())).toBe(true);
    await show({ ...promptWith(true), recordingId: 'rec-2' });
    await user.keyboard('world{Enter}');
    expect([field().value, calls.sent, calls.stay, calls.leave]).toEqual(['hello world', 1, 0, 0]);
    await show(null);
    expect(has(field())).toBe(true);
  });

  it('gives the focus back when it follows a notice that keeps the devices off', async () => {
    const { show, user } = openPage();
    await user.click(field());
    await show(promptWith(false));
    expect(has(button('Stay'))).toBe(true);
    await show(promptWith(true));
    expect(has(field())).toBe(true);
  });

  for (const [name, tabs] of [['Stay', 0], ['Leave', 1]] as const) {
    const places = {
      'was on no element': () => {},
      'was on one that is gone': (chat: { isGone: boolean }) => { chat.isGone = true; },
      'was on one that is disabled now': (chat: { isDisabled: boolean }) => { chat.isDisabled = true; },
    };
    for (const [place, change] of Object.entries(places)) {
      it(`keeps the focus on ${name} after a notice that keeps the devices off when the focus before ${place}`, async () => {
        const { calls, chat, show, user } = openPage();
        if (place !== 'was on no element') await user.click(field());
        await show(promptWith(false));
        for (let i = 0; i < tabs; i += 1) await user.tab();
        expect(has(button(name))).toBe(true);
        change(chat);
        await show(promptWith(true));
        expect([has(button(name)), calls.stay, calls.leave]).toEqual([true, 0, 0]);
      });
    }

    it(`keeps the focus on ${name} through both changes when the person had gone there from the page`, async () => {
      const { calls, show, user } = openPage();
      await user.click(field());
      await show(promptWith(true));
      button(name).focus();
      await show(promptWith(false));
      expect(has(button(name))).toBe(true);
      await show(promptWith(true));
      expect([has(button(name)), calls.stay, calls.leave]).toEqual([true, 0, 0]);
    });
  }

  it('gives the focus back each time that a notice which keeps the devices off has taken it', async () => {
    const { calls, show, user } = openPage();
    await user.click(field());
    for (let i = 0; i < 2; i += 1) {
      await show(promptWith(false));
      expect(has(button('Stay'))).toBe(true);
      await user.tab();
      expect(has(button('Leave'))).toBe(true);
      await show(promptWith(true));
      expect(has(field())).toBe(true);
    }
    expect([calls.stay, calls.leave]).toEqual([0, 0]);
  });

  it('gives way to a notice that keeps the devices off, which takes the focus', async () => {
    const { show, user } = openPage();
    await user.click(field());
    await show(promptWith(true));
    await show(promptWith(false));
    expect(has(button('Stay'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Microphone' }) === null).toBe(true);
  });

  for (const [name, tabs] of [['Leave', 1], ['Stay', 2]] as const) {
    it(`leaves the focus on ${name} when it changes to a notice that keeps the devices off`, async () => {
      const { calls, show, user } = openPage();
      await user.click(field());
      await show(promptWith(true));
      for (let i = 0; i < tabs; i += 1) await user.tab();
      expect(has(button(name))).toBe(true);
      await show(promptWith(false));
      expect([has(button(name)), calls.stay, calls.leave]).toEqual([true, 0, 0]);
    });
  }

  it('starts on Stay in a notice that keeps the devices off for a person who went from Leave to the chat', async () => {
    const { show, user } = openPage();
    await show(promptWith(true));
    button('Leave').focus();
    await user.click(field());
    await user.keyboard('hello');
    expect([has(field()), field().value]).toEqual([true, 'hello']);
    await show(promptWith(false));
    expect(has(button('Stay'))).toBe(true);
  });

  it('starts on Stay in the next notice that keeps the devices off, wherever the focus was in the one before', async () => {
    const { show, user } = openPage();
    await user.click(field());
    await show(promptWith(true));
    await user.tab();
    expect(has(button('Leave'))).toBe(true);
    await show(null);
    await show(promptWith(false));
    expect(has(button('Stay'))).toBe(true);
  });

  it('is read out in full, again when its text changes', async () => {
    const { show } = openPage();
    await show(promptWith(true));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe(
      'This meeting is being recorded' +
        'By choosing Stay, you agree to be recorded.' +
        'If you stay, you are recorded until you leave or the recording ends.' +
        'The others in the meeting can hear and see you. You are not in the recording until you choose Stay.'
    );
    expect(alert.contains(button('Stay'))).toBe(false);
    await show({ ...promptWith(true), screenShareStopped: true });
    expect(screen.getByRole('alert') === alert).toBe(true);
    expect(alert.textContent).toContain('Your screen share was stopped');
  });

  it('is described by both of its sentences, as is the one that keeps the devices off', async () => {
    const { show } = openPage();
    const described = () => {
      const id = screen.getByRole('alertdialog').getAttribute('aria-describedby') ?? '';
      return document.getElementById(id)?.textContent ?? '';
    };
    await show(promptWith(true));
    expect(described()).toMatch(/you agree to be recorded\..*You are not in the recording until you choose Stay\./);
    await show(promptWith(false));
    expect(described()).toMatch(/you agree to be recorded\..*are off until you choose Stay\./);
    expect(screen.queryByRole('alert') === null).toBe(true);
  });

  it('is reached with Tab from the page and left with Shift+Tab', async () => {
    const { show, user } = openPage();
    await user.click(field());
    await show(promptWith(true));
    await user.tab();
    expect(has(button('Leave'))).toBe(true);
    await user.tab();
    expect(has(button('Stay'))).toBe(true);
    await user.tab({ shift: true });
    expect(has(button('Leave'))).toBe(true);
    await user.tab({ shift: true });
    expect(has(field())).toBe(true);
    const parents: Element[] = [];
    for (let el: Element | null = button('Stay'); el; el = el.parentElement) parents.push(el);
    expect(parents.some((el) => el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true')).toBe(false);
  });
});
