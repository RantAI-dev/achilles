import { afterEach, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { QuoteReplyBar } from '../QuoteReplyBar';

afterEach(cleanup);

it('shows a quoted voice message by its length, not its file name', () => {
  render(<QuoteReplyBar target={{ messageId: 'm', senderName: 'Jordan', snippet: 'Sent a file: Voice message 0.14.m4a' }} onCancel={() => {}} />);
  expect(screen.getByTestId('quote-reply-bar').textContent).toBe('Reply to JordanVoice message · 0:14');
});
