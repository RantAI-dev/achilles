type Send = (...message: unknown[]) => unknown;
/** How the client library sends each of them. */
const SENDS = { offer: 'sendOffer', answer: 'sendAnswer', candidate: 'sendIceCandidate' } as const;

export type Held = keyof typeof SENDS;
/** The part of the client library that talks to the server. It has no public way to it. */
export type Signalling = { sendOffer: Send; sendIceCandidate: Send; sendAnswer?: Send };

/**
 * Holds back the next message of this kind, and those that come after it in this time. Then they go out
 * in their order, and everything is as before.
 */
export function holdBack(client: Signalling, what: Held, ms: number, tell: (name: 'held' | 'released') => void, later: (work: () => void, ms: number) => void = setTimeout) {
  const method = SENDS[what];
  const send = client[method];
  if (!send) return;
  const waiting: unknown[][] = [];
  client[method] = (...message) => {
    waiting.push(message);
    if (waiting.length > 1) return;
    tell('held');
    later(() => {
      client[method] = send;
      tell('released');
      for (const each of waiting) send.apply(client, each);
    }, ms);
  };
}
