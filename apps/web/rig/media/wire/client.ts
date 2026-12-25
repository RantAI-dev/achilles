import { describe, goodbye, pings, read, subscribeTo, type Told } from './messages.ts';
import { CLOSED, SIGNAL, UNREADABLE } from './protocol.ts';
import { madeUpAnswer, type Ends } from './sdp.ts';
import { cutText, withoutSecrets } from './secrets.ts';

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
export function openClient(
  line: Line,
  tell: Tell,
  ends: Ends,
  holdsAnswers = false,
  resume?: { pingInterval?: number },
) {
  let holds = holdsAnswers;
  let open = true;
  /** The server said that it is over. It closes the connection, and nothing is said to it any more. */
  let over = false;
  let held: { sdp: string; id: number } | undefined;
  let stopPings = () => {};
  let joined: (answer: Record<string, unknown>) => void;
  let refused: (error: Error) => void;
  const join = new Promise<Record<string, unknown>>((done, fail) => ([joined, refused] = [done, fail]));
  join.catch(() => {});
  const expected = resume ? 'reconnect' : 'join';

  const say = (bytes: Uint8Array) => void (over || line.send(bytes));
  const startPings = (seconds: number) => {
    stopPings();
    if (seconds > 0 && !over) stopPings = line.every(seconds * 1000, () => pings(line.now()).forEach(say));
  };
  const answerHeld = () => {
    if (!held || over) return;
    say(describe({ type: 'answer', sdp: madeUpAnswer(held.sdp, ends), id: held.id }));
    tell(`${SIGNAL}answered`, { id: held.id });
    held = undefined;
  };

  return {
    /** The answer to the join or resume. */
    joined: join,
    hear(frame: Uint8Array | string) {
      let message: Told;
      try {
        message = read(frame);
      } catch {
        // Not the error: it may repeat what came.
        const kind = typeof frame === 'string' ? 'text' : 'bytes';
        tell(UNREADABLE, { kind, length: frame.length });
        refused(new Error(`the server sent ${kind} that are no message`));
        return;
      }
      const { name, detail } = message;
      const shown = withoutSecrets(message);
      tell(`${SIGNAL}${name}`, shown);
      if (name === 'join' && !resume) {
        startPings(Number(detail.pingInterval));
        joined(shown);
      } else if (name === 'reconnect' && resume) {
        startPings(resume.pingInterval ?? 0);
        joined(shown);
      } else if (name === 'leave') {
        refused(new Error(`the server said goodbye: ${String(detail.reason)}`));
        if (detail.action === 'DISCONNECT') {
          over = true;
          stopPings();
        }
      } else if (name === 'offer') {
        held = { sdp: String(detail.sdp), id: Number(detail.id) };
        if (!holds) answerHeld();
      }
      // The client library gives up a join or resume that is answered with something else. Late, this changes nothing.
      if (name !== expected) refused(new Error(`the server said "${name}" before it answered the ${expected}`));
    },
    closed(code: number, reason: string) {
      open = false;
      stopPings();
      refused(new Error(`the server closed the connection with ${code} before it answered`));
      tell(CLOSED, { code, reason: cutText(reason) });
    },
    answers(on: boolean) {
      holds = !on;
      if (on) answerHeld();
    },
    subscribe: (tracks: string[]) => say(subscribeTo(tracks)),
    drop() {
      if (!open) return;
      open = false;
      stopPings();
      line.close();
    },
    leave() {
      if (!open) return;
      say(goodbye());
      line.close();
    },
  };
}

export type Client = ReturnType<typeof openClient>;
