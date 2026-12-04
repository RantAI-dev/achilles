export interface NotificationTarget {
  type: string;
  id: string;
  parentId: string | null;
}

export interface NotificationView {
  id: string;
  recipientId: string;
  kind: string;
  source: string;
  actorId: string | null;
  target: NotificationTarget | null;
  preview: string | null;
  count: number;
  isRead: boolean;
  readAt: string | null;
  isSilent: boolean;
  isRestricted: boolean;
  occurredAt: string;
  createdAt: string;
}

export interface NotificationSettingsView {
  isDndEnabled: boolean;
  dndEndsAt: string | null;
  isDndActive: boolean;
}

export interface ActorView {
  name: string;
  avatarUrl: string | null;
}
