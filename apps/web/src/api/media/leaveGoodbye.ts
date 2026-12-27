import { MEDIA_TOPICS } from './mediaSession';

const LEAVE_FLUSH_MS = 150;
const LEAVE_GOODBYE_BUDGET_MS = 450;

interface DataSender {
  publishData(payload: Uint8Array, options: { reliable: boolean; topic: string }): Promise<unknown>;
}

/**
 * Says goodbye while still connected; bounded so a stuck send never blocks the leave.
 * publishData resolves once the packet is queued, and the leave request on the signal
 * socket can reach the server first and drop it, so give the data channel a moment.
 */
export async function sayLeaveGoodbye(sender: DataSender): Promise<void> {
  try {
    await Promise.race([
      sender
        .publishData(new TextEncoder().encode(JSON.stringify({ state: 'left' })), {
          reliable: true,
          topic: MEDIA_TOPICS.presence,
        })
        .then(() => new Promise<void>((resolve) => setTimeout(resolve, LEAVE_FLUSH_MS))),
      new Promise<void>((resolve) => {
        setTimeout(resolve, LEAVE_GOODBYE_BUDGET_MS);
      }),
    ]);
  } catch {
    // A failed goodbye only costs the host the server's batched disconnect.
  }
}
