// The contract of the document sync client (docs/realtime.md, "Document socket"). It has no UI: a
// session keeps one document of one person in step with the server, and says what a screen must show.
import type * as Y from 'yjs';
import type { PmNode } from '../docCodec';

export type DocRole = 'viewer' | 'commenter' | 'editor';

export type ServerFrame =
  | { type: 'sync'; generation: number; role: DocRole; stateVector: Uint8Array; diff: Uint8Array }
  | { type: 'update'; generation: number; update: Uint8Array }
  | { type: 'ack'; generation: number; seq: number }
  | { type: 'awareness'; peer: PeerAwareness }
  | { type: 'error'; code: string }
  | { type: 'comments'; threadId: string; change: 'created' | 'updated' | 'deleted' }
  /** What this member may do from now on, told to a socket that stays. */
  | { type: 'role'; role: DocRole };

/** Who sent it comes from the server. `state` is what that person's client sent, so it is untrusted. */
export interface PeerAwareness {
  connId: string;
  userId: string;
  displayName: string;
  role: DocRole;
  state: Record<string, unknown> | null;
}

/** The part of a WebSocket the client uses, so the demo and the tests can stand in for it. */
export interface DocSocket {
  onOpen: (() => void) | null;
  onMessage: ((data: ArrayBuffer) => void) | null;
  /** Fires once, also when the socket never opened. */
  onClose: ((code: number) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

export interface DocState {
  generation: number;
  update: Uint8Array;
}

/** Everything the session takes from outside. HTTP calls reject with an `ApiError`. */
export interface DocSyncDeps {
  readState(assetId: string, signal: AbortSignal): Promise<DocState>;
  fetchTicket(assetId: string, signal: AbortSignal): Promise<string>;
  /** `GET /v1/auth/me`: false only when the server says the session has ended. */
  sessionAlive(): Promise<boolean>;
  openSocket(assetId: string): DocSocket;
  /** Runs the state reads of this browser one at a time. */
  stateTurn<T>(read: () => Promise<T>): Promise<T>;
  clock: DocClock;
  /** From 0 to 1, as `Math.random`. */
  random(): number;
  page: DocPage;
  peers: DocTabs;
  unsentText: UnsentTextStore;
}

export interface DocClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface DocPage {
  online(): boolean;
  visible(): boolean;
  /** Going online or offline, and becoming visible or hidden. */
  onChange(run: () => void): () => void;
}

/** Tells the other tabs of this browser that a document socket has closed. */
export interface DocTabs {
  socketClosed(): void;
  onSocketClosed(run: () => void): () => void;
}

/** Readable text of unsent changes, kept in this tab. Works without yjs. */
export interface UnsentTextStore {
  /** False when the storage is full or blocked: closing the page must then ask. */
  save(entry: UnsentText): boolean;
  /** Removes what this page saved. An entry an earlier page left behind stays. */
  remove(userId: string, assetId: string): void;
  /** The entries of one person, of this page and of earlier ones in the tab. */
  list(userId: string): UnsentText[];
  /** Deletes one listed entry, when the person is done with it. */
  discard(entry: UnsentText): void;
  /** Deletes what anyone else left in this tab. */
  removeOthers(userId: string): void;
}

export interface UnsentText {
  userId: string;
  assetId: string;
  title: string;
  blocks: PmNode[];
  savedAt: number;
}

/**
 * `reconnecting` is the only phase without a socket in which a person may go on editing. `paused` waits
 * for a free place, `readOnly` shows a copy that is not live, `stopped` waits for the person.
 */
export type DocPhase = 'loading' | 'joining' | 'draining' | 'live' | 'reconnecting' | 'paused' | 'readOnly' | 'stopped';

export type DocNotice =
  /** A change was refused (4400, 4413, 1009, an unknown 44xx). `continueEditing` goes on. */
  | { kind: 'changeRefused'; why: 'invalid' | 'tooCostly' | 'tooLarge' | 'unknown' }
  /** The role is below editor now, or the document cannot be read any more. */
  | { kind: 'accessLost'; canRead: boolean }
  | { kind: 'signedOut' }
  /** 4401 while the session is alive. `retry` goes on. */
  | { kind: 'connectionRefused' }
  | { kind: 'restored'; by: 'me' | 'someone' | 'unknown' }
  /** 32 documents are open live. Never shown for another 4429. */
  | { kind: 'documentLimit' }
  | { kind: 'temporarilyUnavailable' }
  /** The same change was sent again and again without an answer. `retry` goes on. */
  | { kind: 'cannotSend' };

/**
 * The blocks that `updates` touched in `doc`, the document they were made on. A document that is not
 * text names its own: the default one reads the `default` fragment, and asking for it adds that root.
 */
export type TouchedReader = (doc: Y.Doc, updates: readonly Uint8Array[]) => PmNode[];

export interface DocOpenOptions {
  /** A session is shared: it keeps the reader of whoever opened it first. */
  touched?: TouchedReader;
}

/** Unsaved work of a person, offered back. */
export interface RecoveryCopy {
  /** The blocks the unsaved changes touched, as the person saw them. */
  blocks: PmNode[];
  /**
   * Something did not reach the server and is not in `blocks`: deletions, which have no text to give
   * back, or what a document's own reader failed on.
   */
  deletionsLost: boolean;
}

export interface DocSnapshot {
  phase: DocPhase;
  /** Null until the state has loaded, or when it cannot be read. A new object after every reload. */
  doc: Y.Doc | null;
  generation: number | null;
  /** From SYNC. Null before the first one. */
  role: DocRole | null;
  editable: boolean;
  online: boolean;
  /** Changes without an acknowledgement. */
  unsent: number;
  notice: DocNotice | null;
  recovery: RecoveryCopy | null;
}

/** How a restore started from this session's own history panel ended. */
export type RestoreOutcome =
  | { kind: 'restored'; generation: number }
  | { kind: 'failed' }
  /** No clear answer. `generation` is what the version list says now, null when it could not be read. */
  | { kind: 'unclear'; generation: number | null };

export interface DocSession {
  readonly assetId: string;
  getSnapshot(): DocSnapshot;
  subscribe(run: () => void): () => void;
  /** After a refused change: joins again with the fresh copy. */
  continueEditing(): void;
  /** After `connectionRefused`, `signedOut` or `cannotSend`: joins again with the kept changes. */
  retry(): void;
  dismissNotice(): void;
  dismissRecovery(): void;
  /** The unsent changes as text while they are still queued, for "Copy unsaved text". */
  unsentCopy(): RecoveryCopy | null;
  /**
   * False while a restore runs, and while the copy on screen is old: what `recovery` will hold is not
   * decided yet. It turns true together with a new snapshot.
   */
  settled(): boolean;
  /** Puts the unsent changes in the tab's store now, for a page that goes away. */
  storeUnsent(): void;
  restoreStarted(): void;
  restoreSettled(outcome: RestoreOutcome): void;
  /** Sends the caret and flags of this person, at most every 100 ms. Null clears. */
  setAwareness(state: Record<string, unknown> | null): void;
  /** A new listener is told at once what each connection said last. */
  onAwareness(run: (peer: PeerAwareness) => void): () => void;
  /** A comment changed, or the socket joined again and a hint may be missed (`null`). */
  onComments(run: (threadId: string | null) => void): () => void;
  /** Closes the socket and drops everything. The sessions list calls it, not a screen. */
  destroy(): void;
}

/** The origin of every change that came from the server. Every other origin is this person's. */
export const SERVER_ORIGIN = Symbol('docSync.server');
