import { useSyncExternalStore } from 'react';
import { uploadFile } from '../../../api/clients/blobs';
import { registerStoreReset } from '../../../store/resetRegistry';
import type { DraftUploadDeps } from './composerDrafts';
import { rememberPeaks } from './voicePeaks';
import type { VoiceTake } from './voiceRecorder';

export interface OutgoingVoice {
  key: string;
  /** The composer it was sent from: a conversation, or one of its threads. */
  scope: string;
  seconds: number;
  peaks: number[];
  failed: boolean;
  /** Known once the sound is uploaded; from then on the message itself can show it. */
  blobId: string | null;
}

interface Job {
  take: VoiceTake;
  deps: DraftUploadDeps;
  send: (blobId: string) => Promise<unknown>;
  /** Keep a failed message here with Try again: true in a thread, whose timeline has no Retry of its own. */
  keepFailed: boolean;
  /**
   * Called when the outbox keeps a failed message: the room must not offer a second Retry for the
   * same sound, since one press on each would send it twice.
   */
  release?: (blobId: string) => void;
}

let items: readonly OutgoingVoice[] = [];
const jobs = new Map<string, Job>();
/** Voice messages sent from here, by blob: what the message shows until its own sound is loaded. */
const sent = new Map<string, { seconds: number; peaks: number[] }>();
const listeners = new Set<() => void>();
let seq = 0;

function set(next: readonly OutgoingVoice[]): void {
  items = next;
  listeners.forEach((l) => l());
}

const patch = (key: string, change: Partial<OutgoingVoice>) =>
  set(items.map((item) => (item.key === key ? { ...item, ...change } : item)));

async function deliver(key: string): Promise<void> {
  const job = jobs.get(key);
  if (!job) return;
  let ok = false;
  let blobId = items.find((item) => item.key === key)?.blobId ?? null;
  try {
    if (!blobId) {
      const blob = await uploadFile(job.deps.transport, job.deps.external, job.take.file);
      // A persona switch or a logout emptied the outbox meanwhile; nothing is sent for the next person.
      if (!jobs.has(key)) return;
      blobId = blob.id;
      rememberPeaks(blobId, job.take.peaks);
      sent.set(blobId, { seconds: job.take.seconds, peaks: job.take.peaks });
      patch(key, { blobId });
    }
    ok = Boolean(await job.send(blobId)) || !job.keepFailed;
  } catch {
    ok = false;
  }
  if (!jobs.has(key)) return;
  if (!ok && blobId && job.keepFailed) job.release?.(blobId);
  if (ok) {
    jobs.delete(key);
    set(items.filter((item) => item.key !== key));
  } else patch(key, { failed: true });
}

/** Shows the voice message in its timeline at once, then uploads and sends it. */
export function sendVoice(scope: string, job: Job): void {
  seq += 1;
  const key = `voice-${seq}`;
  jobs.set(key, job);
  const { seconds, peaks } = job.take;
  set([...items, { key, scope, seconds, peaks, failed: false, blobId: null }]);
  void deliver(key);
}

export function retryVoice(key: string): void {
  patch(key, { failed: false });
  void deliver(key);
}

export const sentVoice = (blobId: string | undefined) => (blobId ? sent.get(blobId) : undefined);

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** Voice messages on their way in `scope`, without those the timeline already shows as a message. */
export function useVoiceOutbox(scope: string, shown: (blobId: string) => boolean): OutgoingVoice[] {
  const all = useSyncExternalStore(subscribe, () => items, () => items);
  return all.filter((item) => item.scope === scope && !(item.blobId && shown(item.blobId)));
}

registerStoreReset(() => {
  jobs.clear();
  sent.clear();
  if (items.length > 0) set([]);
});
