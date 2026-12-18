import type { AchillesContextValue } from '../../../store/types';
import { canViewWorkItem } from '../connectedWork/itemRules';
import { resourceRefKey } from '../connectedWork/connectedWorkStore';
import type { ResourceRef } from '../connectedWork/types';
import type { WorkSource } from './types';

/** A Chat message reference: the channel is the resource and the message is the part (C06). */
export function chatMessageRef(conversationId: string, messageId: string): ResourceRef {
  return {
    sourceModule: 'chat',
    resourceType: 'channel',
    resourceId: conversationId,
    partType: 'message',
    partId: messageId,
    revisionId: null,
  };
}

/** A Meetings action-item reference matching the C06 example. */
export function meetingActionRef(meetingId: string, actionItemId: string): ResourceRef {
  return {
    sourceModule: 'meetings',
    resourceType: 'meeting',
    resourceId: meetingId,
    partType: 'action_item',
    partId: actionItemId,
    revisionId: null,
  };
}

/** A meeting-level reference for follow-ups not tied to one action item. */
export function meetingRef(meetingId: string): ResourceRef {
  return {
    sourceModule: 'meetings',
    resourceType: 'meeting',
    resourceId: meetingId,
    partType: null,
    partId: null,
    revisionId: null,
  };
}

export function sourceKeyOf(ref: ResourceRef): string {
  return resourceRefKey(ref);
}

export function sameSource(a: ResourceRef, b: ResourceRef): boolean {
  return (
    a.sourceModule === b.sourceModule &&
    a.resourceType === b.resourceType &&
    a.resourceId === b.resourceId &&
    (a.partType ?? null) === (b.partType ?? null) &&
    (a.partId ?? null) === (b.partId ?? null) &&
    (a.revisionId ?? null) === (b.revisionId ?? null)
  );
}

export function chatConversationLabel(conversation: { kind: string; name?: string | null }): string {
  if (conversation.kind === 'channel') {
    const name = conversation.name?.trim();
    return name ? `#${name}` : 'Channel';
  }
  return conversation.kind === 'dm' ? 'Direct message' : 'Conversation';
}

export function makeChatSource(
  conversation: { id: string; kind: string; name?: string | null },
  messageId: string
): WorkSource {
  const ref = chatMessageRef(conversation.id, messageId);
  const title = chatConversationLabel(conversation);
  return {
    ref,
    key: sourceKeyOf(ref),
    label: `Chat · ${title}`,
    title,
    moduleLabel: 'Chat',
    kindLabel: 'Message',
  };
}

export function makeMeetingActionSource(
  meetingId: string,
  meetingTitle: string,
  actionItemId: string
): WorkSource {
  const ref = meetingActionRef(meetingId, actionItemId);
  return {
    ref,
    key: sourceKeyOf(ref),
    label: meetingTitle.trim().slice(0, 60) || 'Meeting',
    title: meetingTitle.trim() || 'Meeting',
    moduleLabel: 'Meetings',
    kindLabel: 'Action item',
  };
}

/** The Work deep link the shell consumes to open one item. */
export function workItemPath(itemId: string): string {
  return `/tasks?item=${encodeURIComponent(itemId)}`;
}

/**
 * Opens one visible work item through the shell and keeps the canonical deep link in the URL for
 * the shell route reader. ACL is checked here as well as by navigateToEntity.
 */
export function openWorkItem(app: AchillesContextValue, itemId: string): boolean {
  const task = app.tasks.find((row) => row.id === itemId);
  if (!task || !canViewWorkItem(app.currentUser, task, app.projects, app.teams)) {
    app.showToast('Access restricted', "You don't have access to this work item.", 'info');
    return false;
  }
  if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
    const next = workItemPath(itemId);
    if (`${window.location.pathname}${window.location.search}` !== next) {
      window.history.pushState(null, '', next);
    }
  }
  app.navigateToEntity('tasks', itemId);
  return true;
}
