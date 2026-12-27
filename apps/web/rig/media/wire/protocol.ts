/** What a case can have a client without a browser do. The driver holds these clients. */

/**
 * `ours` is the address our product joins with: one connection, and only the client makes offers. With `older`
 * the server has a connection of its own to send on, and makes the offers for it.
 */
export type Address = 'ours' | 'older';

export interface WireCommands {
  /** Asks one of the two addresses a client library uses, and tells only the status. `about` says what is special in the token. */
  knock: {
    needs: { address: Address; at: 'join' | 'check'; token: string | null; about: string };
    gives: { status: number };
  };
  join: {
    needs: {
      address: Address;
      token: string;
      /** Offers a data channel with the join, as Chrome does. */
      offers?: boolean;
      /** Offers of the server are not answered until `answers` says so. */
      holdsAnswers?: boolean;
      /** Defaults to true; false lets the client subscribe by hand. */
      autoSubscribe?: boolean;
    };
    /** The answer to the join, without what is secret in it. */
    gives: Record<string, unknown>;
  };
  /** With `on` an answer that was held back goes out now, and every later one at once. */
  answers: { needs: { on: boolean }; gives: null };
  /** Asks for tracks. A server need not give any by itself to somebody without media. */
  subscribe: { needs: { tracks: string[] }; gives: null };
  /** Sends initial or updated track settings (size and optional layer). */
  settings: { needs: { tracks: string[]; width: number; height: number; quality?: 'LOW' | 'MEDIUM' | 'HIGH' }; gives: null };
  /** Announces a track without sending media. */
  announce: { needs: { cid: string; kind?: 'audio' | 'video'; source?: 'camera' | 'microphone' }; gives: null };
  /** Says goodbye and closes. Does nothing for somebody who is out already. */
  leave: { needs: Record<string, never>; gives: null };
}

export type WireName = keyof WireCommands;
export type WireCall = { [K in WireName]: { do: K; with: WireCommands[K]['needs'] } }[WireName];

/** Events of these clients are state events. A message of the server is called `signal.<its name>`. */
export const SIGNAL = 'signal.';
/** The answer to somebody who only asked. */
export const KNOCKED = `${SIGNAL}knocked`;
/** The server sent something that is no message. Told without what it was, because nothing in it can be cut. */
export const UNREADABLE = `${SIGNAL}unreadable`;
/** The server or the client closed the connection. */
export const CLOSED = `${SIGNAL}closed`;
