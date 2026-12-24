import { describe, goodbye, pings, read, subscribeTo } from './messages.ts';
import { CLOSED, SIGNAL } from './protocol.ts';
import { madeUpAnswer, type Ends } from './sdp.ts';
import { withoutSecrets } from './secrets.ts';

/** The connection to the server and the time, so that a test needs neither. */
export interface Line {
  send(bytes: Uint8Array): void;
  close(): void;
  /** Calls again and again until the returned function is called. */
  every(ms: number, work: () => void): () => void;
  now(): number;
}

export type Tell = (name: string, detail: Record<string, unknown>) => void;

/**
 * One person without a browser, on a connection that is open. Everything the server says is told, and
 * the only things said without being asked are pings and answers.
 */
export function openClient(line: Line, tell: Tell, ends: Ends, holdsAnswers = false) {
  let holds = holdsAnswers;
  let open = true;
  let held: { sdp: string; id: number } | undefined;
  let stopPings = () => {};
  let joined: (answer: Record<string, unknown>) => void;
  let refused: (error: Error) => void;
  const join = new Promise<Record<string, unknown>>((done, fail) => ([joined, refused] = [done, fail]));
  join.catch(() => {});

  const answerHeld = () => {
    if (!held) return;
    line.send(describe({ type: 'answer', sdp: madeUpAnswer(held.sdp, ends), id: held.id }));
    tell(`${SIGNAL}answered`, { id: held.id });
    held = undefined;
  };

  return {
    /** The answer to the join. */
    joined: join,
    hear(bytes: Uint8Array) {
      const message = read(bytes);
      const { name, detail } = message;
      const shown = withoutSecrets(message);
      tell(`${SIGNAL}${name}`, shown);
      if (name === 'join') {
        const seconds = Number(detail.pingInterval);
        if (seconds > 0) stopPings = line.every(seconds * 1000, () => pings(line.now()).forEach(line.send));
        joined(shown);
      } else if (name === 'leave') {
        refused(new Error(`the server said goodbye: ${String(detail.reason)}`));
      } else if (name === 'offer') {
        held = { sdp: String(detail.sdp), id: Number(detail.id) };
        if (!holds) answerHeld();
      }
    },
    closed(code: number, reason: string) {
      open = false;
      stopPings();
      refused(new Error(`the server closed the connection with ${code} before it answered`));
      tell(CLOSED, { code, reason });
    },
    answers(on: boolean) {
      holds = !on;
      if (on) answerHeld();
    },
    subscribe: (tracks: string[]) => line.send(subscribeTo(tracks)),
    leave() {
      if (!open) return;
      line.send(goodbye());
      line.close();
    },
  };
}

export type Client = ReturnType<typeof openClient>;
