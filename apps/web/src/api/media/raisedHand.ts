import { MEDIA_TOPICS } from './mediaSession';

interface DataPublisher {
  publishData(
    payload: Uint8Array,
    options: { reliable: boolean; topic: string; destinationIdentities?: string[] }
  ): Promise<unknown>;
}

function publish(
  sender: DataPublisher,
  message: { raised: true } | { ask: true } | { ask: true; raised: true },
  to?: string
): void {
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

/**
 * Reconnects forget what the room showed before the cut: a hand raised or lowered while
 * away is invisible, so every remote hand goes and the room is asked again. An own raised
 * hand is announced with the ask and again after it, because a page that clears the sender
 * on any ask must still end with the hand up, and a newer page must not drop it either.
 */
export function resyncRaisedHandsOnReconnect(sender: DataPublisher, ownIdentity: string, hands: Set<string>): void {
  const ownHandUp = hands.has(ownIdentity);
  for (const identity of [...hands]) {
    if (identity !== ownIdentity) hands.delete(identity);
  }
  if (ownHandUp) {
    publish(sender, { ask: true, raised: true });
    publish(sender, { raised: true });
  } else {
    publish(sender, { ask: true });
  }
}

/**
 * Applies one message of the hand topic from another person. True when the snapshot must be sent again.
 * The sender need not be listed here yet: an answer can arrive before the server lists a joiner.
 */
export function applyHandMessage(
  sender: DataPublisher,
  payload: Uint8Array,
  from: string,
  ownHandUp: boolean,
  hands: Set<string>
): boolean {
  let message: { ask?: unknown; raised?: unknown } | null;
  try {
    message = JSON.parse(new TextDecoder().decode(payload)) as { ask?: unknown; raised?: unknown } | null;
  } catch {
    return false;
  }
  if (!message || typeof message !== 'object') return false;
  if (message.ask === true) {
    if (ownHandUp) sendRaisedHand(sender, from);
    if (message.raised === true) {
      // A reconnecting asker announces its own hand with the ask: it stays up here too.
      hands.add(from);
      return true;
    }
    // A page asks right after its own connect, when its hand is down: a hand of its earlier session goes.
    return hands.delete(from);
  }
  if (typeof message.raised !== 'boolean') return false;
  if (message.raised) hands.add(from);
  else hands.delete(from);
  return true;
}
