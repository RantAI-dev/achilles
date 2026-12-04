export interface BuzzRecipientRecord {
  id: string;
  buzzId: string;
  conversationId: string;
  messageId: string;
  orgId: string;
  userId: string;
  acknowledgedAt: string | null;
  order: number;
}

export interface BuzzRecord {
  id: string;
  conversationId: string;
  messageId: string;
  senderOrgId: string;
  senderId: string;
  isAll: boolean;
  createdAt: string;
  order: number;
  recipients: BuzzRecipientRecord[];
}

export interface BuzzIdempotencyRecord {
  isAll: boolean;
  recipientIds: string[];
  buzzId: string;
}

function buzzIdempotencyKey(messageId: string, senderId: string, key: string): string {
  return `${messageId}:${senderId}:${key}`;
}

/** Holds W2-1 PR3a buzz records and route-21 idempotency state outside `chatStore.ts`. */
export class ChatBuzzStore {
  private byMessage = new Map<string, BuzzRecord[]>();
  private byId = new Map<string, BuzzRecord>();
  private idempotency = new Map<string, BuzzIdempotencyRecord>();

  reset(): void {
    this.byMessage.clear();
    this.byId.clear();
    this.idempotency.clear();
  }

  getMessageBuzzes(messageId: string): BuzzRecord[] {
    return this.byMessage.get(messageId) ?? [];
  }

  getById(buzzId: string): BuzzRecord | undefined {
    return this.byId.get(buzzId);
  }

  addBuzz(record: BuzzRecord): void {
    let list = this.byMessage.get(record.messageId);
    if (!list) {
      list = [];
      this.byMessage.set(record.messageId, list);
    }
    list.push(record);
    this.byId.set(record.id, record);
  }

  getIdempotency(
    messageId: string,
    senderId: string,
    key: string
  ): BuzzIdempotencyRecord | undefined {
    return this.idempotency.get(buzzIdempotencyKey(messageId, senderId, key));
  }

  setIdempotency(
    messageId: string,
    senderId: string,
    key: string,
    record: BuzzIdempotencyRecord
  ): void {
    this.idempotency.set(buzzIdempotencyKey(messageId, senderId, key), record);
  }

  listRecipientRowsForUser(
    orgId: string,
    userId: string
  ): Array<{ buzz: BuzzRecord; recipient: BuzzRecipientRecord }> {
    const out: Array<{ buzz: BuzzRecord; recipient: BuzzRecipientRecord }> = [];
    for (const buzz of this.byId.values()) {
      for (const recipient of buzz.recipients) {
        if (recipient.orgId === orgId && recipient.userId === userId) {
          out.push({ buzz, recipient });
        }
      }
    }
    return out;
  }

  listRecipientRowsForMessageUser(
    messageId: string,
    orgId: string,
    userId: string
  ): Array<{ buzz: BuzzRecord; recipient: BuzzRecipientRecord }> {
    const out: Array<{ buzz: BuzzRecord; recipient: BuzzRecipientRecord }> = [];
    for (const buzz of this.getMessageBuzzes(messageId)) {
      for (const recipient of buzz.recipients) {
        if (recipient.orgId === orgId && recipient.userId === userId) {
          out.push({ buzz, recipient });
        }
      }
    }
    return out;
  }
}
