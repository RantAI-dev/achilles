import type { components } from '../api/schema.gen';
import { trimWhitespace } from './http';
import { countVisibleUnread, isTargetVisible } from './notificationsCount';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export type NotificationResponse = components['schemas']['NotificationResponse'];
export type NotificationSettingsResponse = components['schemas']['NotificationSettingsResponse'];

let lastV7Ms = 0;
let lastV7Seq = 0;

function nextUuidV7(): string {
  let ms = Date.now();
  if (ms <= lastV7Ms) {
    ms = lastV7Ms;
    lastV7Seq += 1;
    if (lastV7Seq > 0xfff) {
      ms += 1;
      lastV7Ms = ms;
      lastV7Seq = 0;
    }
  } else {
    lastV7Ms = ms;
    lastV7Seq = 0;
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hi = Math.floor(ms / 0x10000);
  const lo = ms & 0xffff;
  bytes[0] = (hi >>> 24) & 0xff;
  bytes[1] = (hi >>> 16) & 0xff;
  bytes[2] = (hi >>> 8) & 0xff;
  bytes[3] = hi & 0xff;
  bytes[4] = (lo >>> 8) & 0xff;
  bytes[5] = lo & 0xff;
  bytes[6] = 0x70 | ((lastV7Seq >>> 8) & 0x0f);
  bytes[7] = lastV7Seq & 0xff;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const MAX_PREVIEW_CHARS = 140;

export interface NotificationDraft {
  recipientOrgId: string;
  recipientUserId: string;
  kind: string;
  source: string;
  actorId: string | null;
  target: {
    type: string;
    id: string;
    parentId: string | null;
  };
  preview: string | null;
  groupKey: string | null;
  groupSeq: number | null;
  occurredAt?: string;
  /** When set, the draft is dropped if any row of its group already exists, read or unread. */
  once?: boolean;
}

export interface NotificationRecord {
  id: string;
  orgId: string;
  recipientId: string;
  kind: string;
  source: string;
  actorId: string | null;
  target: {
    type: string;
    id: string;
    parentId: string | null;
  };
  preview: string | null;
  groupKey: string | null;
  groupSeq: number | null;
  count: number;
  isRead: boolean;
  readAt: string | null;
  isSilent: boolean;
  occurredAt: string;
  occurredAtUs: string;
  occurredAtMs: number;
  createdAt: string;
  /** Store bump counter value when a grouped bump last moved this row; absent until first bump. */
  bumpSeq?: number;
}

export interface NotificationSettingsRecord {
  isDndEnabled: boolean;
  dndEndsAt: string | null;
  dndEndsAtMs: number | null;
}

export interface ParsedRfc3339 {
  ms: number;
  wireUtc: string;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function maxDayInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

function parseAsciiDigits(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  return Number.parseInt(raw, 10);
}

/**
 * Strict RFC 3339 parser matching `achilles_notify::time::ParsedInstant::parse_rfc3339`:
 * requires `YYYY-MM-DD[T|t]HH:MM:SS(.frac)?(Z|z|[+-]HH:MM)` and valid calendar fields.
 */
export function parseRfc3339(raw: string): ParsedRfc3339 | null {
  if (!/^[\x00-\x7F]+$/.test(raw) || raw.length < 20) return null;
  if (
    raw[4] !== '-' ||
    raw[7] !== '-' ||
    (raw[10] !== 'T' && raw[10] !== 't') ||
    raw[13] !== ':' ||
    raw[16] !== ':'
  ) {
    return null;
  }

  const year = parseAsciiDigits(raw.slice(0, 4));
  const month = parseAsciiDigits(raw.slice(5, 7));
  const day = parseAsciiDigits(raw.slice(8, 10));
  const hour = parseAsciiDigits(raw.slice(11, 13));
  const minute = parseAsciiDigits(raw.slice(14, 16));
  const second = parseAsciiDigits(raw.slice(17, 19));
  if (
    year === null ||
    month === null ||
    day === null ||
    hour === null ||
    minute === null ||
    second === null
  ) {
    return null;
  }
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > maxDayInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  let pos = 19;
  let fracMs = 0;
  if (raw[pos] === '.') {
    pos += 1;
    const start = pos;
    while (pos < raw.length && raw[pos] >= '0' && raw[pos] <= '9') {
      pos += 1;
    }
    if (pos === start) return null;
    const fracStr = raw.slice(start, pos);
    const padded = (fracStr + '000').slice(0, 3);
    fracMs = Number.parseInt(padded, 10);
  }

  let offsetMs = 0;
  const tz = raw[pos];
  if ((tz === 'Z' || tz === 'z') && pos + 1 === raw.length) {
    offsetMs = 0;
  } else if ((tz === '+' || tz === '-') && pos + 6 === raw.length && raw[pos + 3] === ':') {
    const offH = parseAsciiDigits(raw.slice(pos + 1, pos + 3));
    const offM = parseAsciiDigits(raw.slice(pos + 4, pos + 6));
    if (offH === null || offM === null || offH > 23 || offM > 59) return null;
    const totalMs = (offH * 3600 + offM * 60) * 1000;
    offsetMs = tz === '-' ? -totalMs : totalMs;
  } else {
    return null;
  }

  const base = new Date(0);
  base.setUTCFullYear(year, month - 1, day);
  base.setUTCHours(hour, minute, second, fracMs);
  const utcMs = base.getTime() - offsetMs;
  const utcDate = new Date(utcMs);
  const utcYear = utcDate.getUTCFullYear();
  if (Number.isNaN(utcMs) || utcYear < 1 || utcYear > 9999) return null;

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  const pad4 = (n: number) => String(n).padStart(4, '0');
  const wireUtc =
    `${pad4(utcYear)}-${pad2(utcDate.getUTCMonth() + 1)}-${pad2(utcDate.getUTCDate())}` +
    `T${pad2(utcDate.getUTCHours())}:${pad2(utcDate.getUTCMinutes())}:${pad2(utcDate.getUTCSeconds())}` +
    `.${pad3(utcDate.getUTCMilliseconds())}Z`;

  return { ms: utcMs, wireUtc };
}

/** Trims Unicode White_Space and cuts to 140 Unicode scalar values; null when empty. */
export function trimPreview(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = trimWhitespace(raw);
  if (trimmed.length === 0) return null;
  return [...trimmed].slice(0, MAX_PREVIEW_CHARS).join('');
}

function toOccurredAtUs(wireUtc: string): string {
  // wireUtc is YYYY-MM-DDTHH:MM:SS.sssZ -> YYYY-MM-DDTHH:MM:SS.sss000Z
  return `${wireUtc.slice(0, -1)}000Z`;
}

function settingsKey(orgId: string, userId: string): string {
  return `${orgId}:${userId}`;
}

export function toWireNotification(
  store: DemoStore,
  row: NotificationRecord,
  orgId: string,
  userId: string
): NotificationResponse {
  const visible = isTargetVisible(store, row, orgId, userId);
  if (!visible) {
    return {
      id: row.id,
      recipientId: row.recipientId,
      kind: row.kind,
      source: row.source,
      actorId: null,
      target: null,
      preview: null,
      count: row.count,
      isRead: row.isRead,
      readAt: row.readAt,
      isSilent: row.isSilent,
      isRestricted: true,
      occurredAt: row.occurredAt,
      createdAt: row.createdAt,
    };
  }
  return {
    id: row.id,
    recipientId: row.recipientId,
    kind: row.kind,
    source: row.source,
    actorId: row.actorId,
    target: { ...row.target },
    preview: row.preview,
    count: row.count,
    isRead: row.isRead,
    readAt: row.readAt,
    isSilent: row.isSilent,
    isRestricted: false,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

export class NotificationsStore {
  rows: NotificationRecord[] = [];
  settings = new Map<string, NotificationSettingsRecord>();
  /** Plays the server's transaction id for bumped rows; see `notificationsCursor.ts`. */
  bumpCounter = 0;

  reset(): void {
    this.rows = [];
    this.settings.clear();
    this.bumpCounter = 0;
  }

  isDndActive(orgId: string, userId: string, nowMs = Date.now()): boolean {
    const rec = this.settings.get(settingsKey(orgId, userId));
    if (!rec || !rec.isDndEnabled) return false;
    return rec.dndEndsAtMs === null || rec.dndEndsAtMs > nowMs;
  }

  getSettings(orgId: string, userId: string, nowMs = Date.now()): NotificationSettingsResponse {
    const rec = this.settings.get(settingsKey(orgId, userId));
    if (!rec) {
      return { isDndEnabled: false, dndEndsAt: null, isDndActive: false };
    }
    return {
      isDndEnabled: rec.isDndEnabled,
      dndEndsAt: rec.dndEndsAt,
      isDndActive: rec.isDndEnabled && (rec.dndEndsAtMs === null || rec.dndEndsAtMs > nowMs),
    };
  }

  putSettings(
    orgId: string,
    userId: string,
    isDndEnabled: boolean,
    dndEndsAt: string | null,
    dndEndsAtMs: number | null,
    nowMs = Date.now()
  ): NotificationSettingsResponse {
    this.settings.set(settingsKey(orgId, userId), {
      isDndEnabled,
      dndEndsAt,
      dndEndsAtMs,
    });
    return this.getSettings(orgId, userId, nowMs);
  }

  unreadCount(store: DemoStore, orgId: string, userId: string): number {
    return countVisibleUnread(store, this.rows, orgId, userId);
  }

  ingestDraft(store: DemoStore, draft: NotificationDraft): NotificationRecord | null {
    if (draft.actorId !== null && draft.actorId === draft.recipientUserId) {
      return null;
    }
    const user = store.users.get(draft.recipientUserId);
    const membership = store.findMembership(draft.recipientOrgId, draft.recipientUserId);
    if (!user || !membership || user.status !== 'active' || membership.deactivatedAt !== null) {
      return null;
    }

    const now = store.nowIso();
    const occurredAt = draft.occurredAt ?? now;
    const occurredAtMs = Date.parse(occurredAt);
    const occurredAtUs = toOccurredAtUs(occurredAt);
    const preview = trimPreview(draft.preview);
    const isSilent = this.isDndActive(draft.recipientOrgId, draft.recipientUserId);

    if (draft.once && draft.groupKey !== null) {
      const groupExists = this.rows.some(
        (r) =>
          r.orgId === draft.recipientOrgId &&
          r.recipientId === draft.recipientUserId &&
          r.source === draft.source &&
          r.kind === draft.kind &&
          r.groupKey === draft.groupKey
      );
      if (groupExists) return null;
    }

    if (draft.groupKey !== null) {
      const existing = this.rows.find(
        (r) =>
          r.orgId === draft.recipientOrgId &&
          r.recipientId === draft.recipientUserId &&
          r.source === draft.source &&
          r.kind === draft.kind &&
          r.groupKey === draft.groupKey &&
          !r.isRead
      );

      if (existing) {
        existing.count += 1;
        existing.isSilent = isSilent;
        const shouldReplace =
          draft.groupSeq !== null &&
          (existing.groupSeq === null || draft.groupSeq > existing.groupSeq);
        if (shouldReplace) {
          existing.preview = preview;
          existing.actorId = draft.actorId;
          existing.occurredAt = occurredAt;
          existing.occurredAtUs = occurredAtUs;
          existing.occurredAtMs = occurredAtMs;
          existing.groupSeq = draft.groupSeq;
          existing.bumpSeq = ++this.bumpCounter;
        }
        this.publishUpsert(store, existing, 'notification.updated');
        return existing;
      }
    }

    const created: NotificationRecord = {
      id: nextUuidV7(),
      orgId: draft.recipientOrgId,
      recipientId: draft.recipientUserId,
      kind: draft.kind,
      source: draft.source,
      actorId: draft.actorId,
      target: { ...draft.target },
      preview,
      groupKey: draft.groupKey,
      groupSeq: draft.groupSeq,
      count: 1,
      isRead: false,
      readAt: null,
      isSilent,
      occurredAt,
      occurredAtUs,
      occurredAtMs,
      createdAt: now,
    };
    this.rows.push(created);
    this.publishUpsert(store, created, 'notification.created');
    return created;
  }

  closeGroupRead(
    store: DemoStore,
    opts: {
      orgId: string;
      userId: string;
      source: string;
      kind: string;
      groupKey: string;
      upToSeq: number;
    }
  ): string[] {
    const now = store.nowIso();
    const closedIds: string[] = [];
    for (const r of this.rows) {
      if (
        r.orgId === opts.orgId &&
        r.recipientId === opts.userId &&
        r.source === opts.source &&
        r.kind === opts.kind &&
        r.groupKey === opts.groupKey &&
        !r.isRead &&
        (r.groupSeq === null || r.groupSeq <= opts.upToSeq)
      ) {
        r.isRead = true;
        r.readAt = now;
        closedIds.push(r.id);
      }
    }
    if (closedIds.length > 0) {
      this.publishRead(store, opts.orgId, opts.userId, closedIds, null);
    }
    return closedIds;
  }

  /** `conversation.read` also closes thread replies in that conversation (W2-14). */
  closeThreadRepliesRead(
    store: DemoStore,
    orgId: string,
    userId: string,
    conversationId: string,
    upToSeq: number
  ): string[] {
    const now = store.nowIso();
    const closedIds: string[] = [];
    for (const r of this.rows) {
      if (
        r.orgId === orgId &&
        r.recipientId === userId &&
        r.source === 'chat' &&
        r.kind === 'chat_thread_reply' &&
        r.target.parentId === conversationId &&
        !r.isRead &&
        (r.groupSeq === null || r.groupSeq <= upToSeq)
      ) {
        r.isRead = true;
        r.readAt = now;
        closedIds.push(r.id);
      }
    }
    if (closedIds.length > 0) {
      this.publishRead(store, orgId, userId, closedIds, null);
    }
    return closedIds;
  }

  /** Asks the leaver's client to recount after a roster change, even when the count is unchanged. */
  publishRestricted(store: DemoStore, orgId: string, userId: string): void {
    store.eventBus.publishToUser(orgId, userId, {
      id: randomUuid(),
      type: 'notification.restricted',
      occurredAt: store.nowIso(),
      tenantId: orgId,
      data: { unreadCount: this.unreadCount(store, orgId, userId) },
    });
  }

  markOneRead(
    store: DemoStore,
    orgId: string,
    userId: string,
    notificationId: string
  ): 'not_found' | 'already_read' | 'marked' {
    const row = this.rows.find(
      (r) => r.id === notificationId && r.orgId === orgId && r.recipientId === userId
    );
    if (!row) return 'not_found';
    if (row.isRead) return 'already_read';
    row.isRead = true;
    row.readAt = store.nowIso();
    this.publishRead(store, orgId, userId, [row.id], null);
    return 'marked';
  }

  markAllRead(
    store: DemoStore,
    orgId: string,
    userId: string,
    upTo: ParsedRfc3339 | null
  ): number {
    const now = store.nowIso();
    for (const r of this.rows) {
      if (
        r.orgId === orgId &&
        r.recipientId === userId &&
        !r.isRead &&
        (upTo === null || r.occurredAtMs <= upTo.ms)
      ) {
        r.isRead = true;
        r.readAt = now;
      }
    }
    const unread = this.unreadCount(store, orgId, userId);
    this.publishRead(store, orgId, userId, null, upTo ? upTo.wireUtc : null, unread);
    return unread;
  }

  private publishUpsert(
    store: DemoStore,
    row: NotificationRecord,
    eventType: 'notification.created' | 'notification.updated'
  ): void {
    const notification = toWireNotification(store, row, row.orgId, row.recipientId);
    const unreadCount = this.unreadCount(store, row.orgId, row.recipientId);
    store.eventBus.publishToUser(row.orgId, row.recipientId, {
      id: randomUuid(),
      type: eventType,
      occurredAt: store.nowIso(),
      tenantId: row.orgId,
      data: { notification, unreadCount },
    });
  }

  private publishRead(
    store: DemoStore,
    orgId: string,
    userId: string,
    ids: string[] | null,
    upToOccurredAt: string | null,
    unreadCount = this.unreadCount(store, orgId, userId)
  ): void {
    store.eventBus.publishToUser(orgId, userId, {
      id: randomUuid(),
      type: 'notification.read',
      occurredAt: store.nowIso(),
      tenantId: orgId,
      data: { ids, upToOccurredAt, unreadCount },
    });
  }
}
