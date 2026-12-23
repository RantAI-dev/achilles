// Demo-door record of completed idempotent creates, keyed by org, actor, scope and key. A repeat
// of a key within the TTL replays the first resource when its canonical request body matches, and
// conflicts when it does not; an expired entry is dropped and the key may be reused. Only a
// successful create records an entry, so a refused attempt never burns its key.

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export type IdempotencyScope =
  | 'calendar_event_create'
  | 'team_create'
  | 'doc_comment_thread_create'
  | 'doc_comment_create'
  | 'doc_mention_notify'
  | 'chat_doc_create';

export type IdempotencyLookup =
  | { kind: 'miss' }
  | { kind: 'replay'; resourceId: string }
  | { kind: 'mismatch' };

interface IdempotencyEntry {
  resourceId: string;
  requestBody: string;
  expiresAtMs: number;
}

export class DemoIdempotencyStore {
  private entries = new Map<string, IdempotencyEntry>();

  private static keyOf(orgId: string, actorId: string, scope: IdempotencyScope, key: string): string {
    return `${orgId}:${actorId}:${scope}:${key}`;
  }

  lookup(
    orgId: string,
    actorId: string,
    scope: IdempotencyScope,
    key: string,
    requestBody: string,
    nowMs: number
  ): IdempotencyLookup {
    const id = DemoIdempotencyStore.keyOf(orgId, actorId, scope, key);
    const entry = this.entries.get(id);
    if (!entry) return { kind: 'miss' };
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(id);
      return { kind: 'miss' };
    }
    if (entry.requestBody !== requestBody) return { kind: 'mismatch' };
    return { kind: 'replay', resourceId: entry.resourceId };
  }

  record(
    orgId: string,
    actorId: string,
    scope: IdempotencyScope,
    key: string,
    requestBody: string,
    resourceId: string,
    nowMs: number,
    ttlMs: number = IDEMPOTENCY_TTL_MS
  ): void {
    this.entries.set(DemoIdempotencyStore.keyOf(orgId, actorId, scope, key), {
      resourceId,
      requestBody,
      expiresAtMs: nowMs + ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }
}
