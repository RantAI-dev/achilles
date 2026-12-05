import type { Dispatch, SetStateAction } from 'react';
import type { QuoteReplyTarget } from './quoteReply';

/**
 * Clears the reply bar once `sending` succeeds, but only while the bar still shows the target that
 * was sent. A slow send must not drop a reply the user picked meanwhile, in this conversation or
 * another one (W2-17). A failed send keeps the bar, so the retry keeps its quote.
 */
export function clearReplyAfterSend<T>(
  sending: Promise<T | null>,
  sent: QuoteReplyTarget | null,
  setReplyTarget: Dispatch<SetStateAction<QuoteReplyTarget | null>>
): void {
  void sending.then((msg) => {
    if (msg) setReplyTarget((current) => (current === sent ? null : current));
  });
}
