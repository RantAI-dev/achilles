import { MEDIA_TOPICS } from './mediaSession';

interface DataPublisher {
  publishData(
    payload: Uint8Array,
    options: { reliable: boolean; topic: string; destinationIdentities?: string[] }
  ): Promise<unknown>;
}

function publish(sender: DataPublisher, message: { raised: true } | { ask: true }, to?: string): void {
  void sender
    .publishData(new TextEncoder().encode(JSON.stringify(message)), {
      reliable: true,
      topic: MEDIA_TOPICS.hand,
      destinationIdentities: to ? [to] : undefined,
    })
    .catch(() => {});
}

/** Says your hand is up, to the whole room or to one identity. A failed send is dropped. */
export function sendRaisedHand(sender: DataPublisher, to?: string): void {
  publish(sender, { raised: true }, to);
}

/** A page that has just connected asks who has a hand up: the others may see no join event for it. */
export function askForRaisedHands(sender: DataPublisher): void {
  publish(sender, { ask: true });
}

/** Answers an ask by identity, so the asker need not be listed here yet. False when it is no ask. */
export function answerHandAsk(
  sender: DataPublisher,
  payload: Uint8Array,
  asker: string | undefined,
  handUp: boolean
): boolean {
  try {
    const message = JSON.parse(new TextDecoder().decode(payload)) as { ask?: unknown } | null;
    if (message?.ask !== true) return false;
  } catch {
    return false;
  }
  if (asker && handUp) sendRaisedHand(sender, asker);
  return true;
}
