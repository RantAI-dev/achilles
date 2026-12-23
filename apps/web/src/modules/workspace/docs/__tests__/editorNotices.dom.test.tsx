// What the editor says about text that was not kept: the person can still take it with them.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { EditorNotices } from '../EditorNotices';
import { NO_NOTICES, nextNotices, type DismissibleNotice } from '../useDocEditor';

const clipboard: string[] = [];
const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

const paragraph = (value: string) => ({ type: 'paragraph', content: [{ type: 'text', text: value }] });

afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  cleanup();
});

async function copy(label: string): Promise<string> {
  const user = userEvent.setup();
  clipboard.length = 0;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (value: string) => void clipboard.push(value) },
  });
  await user.click(screen.getByRole('button', { name: label }));
  return clipboard.join();
}

describe('editor notices', () => {
  it('keeps the text of both steps that were too large', () => {
    const once = nextNotices(NO_NOTICES, { kind: 'stepTooLarge', text: [paragraph('Venue')] });
    const twice = nextNotices(once, { kind: 'stepTooLarge', text: [paragraph('Catering')] });
    expect(twice.stepTooLarge).toEqual([paragraph('Venue'), paragraph('Catering')]);
    // The same step tried again.
    const again = nextNotices(twice, { kind: 'stepTooLarge', text: [paragraph('Catering')] });
    expect(again.stepTooLarge).toEqual([paragraph('Venue'), paragraph('Catering')]);
  });

  it('keeps both texts when text is lost twice', () => {
    const once = nextNotices(NO_NOTICES, { kind: 'textLost', text: [paragraph('Venue')] });
    const twice = nextNotices(once, { kind: 'textLost', text: [paragraph('Catering')] });
    expect(twice.textLost?.length).toBe(2);
  });

  it('follows the editor when the document can be shown again', () => {
    const broken = nextNotices(NO_NOTICES, { kind: 'broken' });
    expect(broken.broken).toBe(true);
    expect(nextNotices(broken, { kind: 'mended' }).broken).toBe(false);
  });

  it('says why the document is read-only, with nothing to close', () => {
    render(<EditorNotices notices={{ ...NO_NOTICES, broken: true }} onDismiss={() => {}} />);
    expect(screen.getByRole('alert').textContent).toBe(
      'Parts of this document cannot be shown here, so it is read-only',
    );
    expect(screen.queryByRole('button') === null).toBe(true);
  });

  it('says a change was too large, and closes', async () => {
    const closed: DismissibleNotice[] = [];
    render(<EditorNotices notices={{ ...NO_NOTICES, changeTooLarge: true }} onDismiss={(n) => closed.push(n)} />);
    expect(screen.getByRole('alert').textContent).toBe('This change is too large to save in one step');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(closed).toEqual(['changeTooLarge']);
  });

  it('offers the text of a step that was not made, and points to the history', async () => {
    render(
      <EditorNotices notices={{ ...NO_NOTICES, stepTooLarge: [paragraph('The old agenda')] }} onDismiss={() => {}} />,
    );
    expect(screen.getByRole('alert').textContent).toContain('Version history');
    expect(await copy('Copy the deleted text')).toBe('The old agenda');
  });

  it('offers the text that went with a block', async () => {
    render(<EditorNotices notices={{ ...NO_NOTICES, textLost: [paragraph('Our figures')] }} onDismiss={() => {}} />);
    expect(await copy('Copy your text')).toBe('Our figures');
  });
});
