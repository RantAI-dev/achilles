import { describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { chatNav } from '../../../modules/chat/state/chatNav';
import { getMeetingsNavSnapshot, setActiveMeetingId } from '../../../modules/meetings/state/meetingsNav';
import { takeCommentRequest } from '../../../modules/workspace/docs/comments/openPlace';
import {
  clearPendingWorkItem,
  snapshotPendingWorkItem,
} from '../../../modules/tasks/workShell/workNavStore';
import { openNotificationTarget, shouldToastNotification } from '../targetNav';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'conversation', id: 'conv-1', parentId: null },
    preview: 'Hello there',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: new Date(2026, 11, 4, 23, 50, 0).toISOString(),
    createdAt: new Date(2026, 11, 4, 23, 50, 0).toISOString(),
    ...overrides,
  };
}

describe('shouldToastNotification', () => {
  it('suppresses silent, restricted, and active-conversation notifications', () => {
    const dm = makeNotification({ target: { type: 'conversation', id: 'conv-1', parentId: null } });
    const mention = makeNotification({
      kind: 'chat_mention',
      target: { type: 'message', id: 'msg-1', parentId: 'conv-1' },
    });

    expect(shouldToastNotification(dm, null)).toBe(true);
    expect(shouldToastNotification(dm, 'conv-2')).toBe(true);
    expect(shouldToastNotification(dm, 'conv-1')).toBe(false);
    expect(shouldToastNotification(mention, 'conv-1')).toBe(false);
    expect(shouldToastNotification(mention, 'conv-2')).toBe(true);
    expect(shouldToastNotification({ ...dm, isSilent: true }, null)).toBe(false);
    expect(shouldToastNotification({ ...dm, isRestricted: true }, null)).toBe(false);
  });
});

describe('openNotificationTarget', () => {
  it('opens conversation/message targets in chat and opens nothing when restricted', () => {
    const navigate = mock(() => {});

    expect(
      openNotificationTarget(
        makeNotification({ target: { type: 'conversation', id: 'conv-9', parentId: null } }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-9');

    navigate.mockClear();
    expect(
      openNotificationTarget(
        makeNotification({ target: { type: 'message', id: 'msg-1', parentId: 'conv-7' } }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');

    navigate.mockClear();
    expect(
      openNotificationTarget(makeNotification({ isRestricted: true, target: null }), navigate)
    ).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens the conversation of a missed call', () => {
    const navigate = mock(() => {});
    expect(
      openNotificationTarget(
        makeNotification({
          kind: 'call_missed',
          source: 'calls',
          target: { type: 'conversation', id: 'conv-dm-jordan', parentId: null },
        }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-dm-jordan');
  });

  it('opens a thread reply with its thread open, and a reaction as the conversation alone', () => {
    const navigate = mock(() => {});
    chatNav.setOpenThread(null);

    expect(
      openNotificationTarget(
        makeNotification({
          kind: 'chat_thread_reply',
          target: { type: 'message', id: 'root-1', parentId: 'conv-7' },
        }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');
    expect(chatNav.getSnapshot().openThreadRootId).toBe('root-1');

    navigate.mockClear();
    expect(
      openNotificationTarget(
        makeNotification({
          kind: 'chat_reaction',
          target: { type: 'message', id: 'msg-1', parentId: 'conv-7' },
        }),
        navigate
      )
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith('chat', 'conv-7');

    chatNav.setOpenThread(null);
  });
});

describe('openNotificationTarget for a workspace share', () => {
  it('opens the Workspace on the file by id, like any other deep link', () => {
    const calls: unknown[][] = [];
    const navigate = (module: string, entityId?: string) => {
      calls.push([module, entityId]);
    };

    const share = makeNotification({
      kind: 'workspace_share',
      source: 'workspace',
      target: { type: 'asset', id: 'asset-42', parentId: null },
    });
    expect(openNotificationTarget(share, navigate)).toBe(true);
    expect(calls).toEqual([['workspace', 'asset-42']]);
  });

  it('opens nothing for a restricted share', () => {
    const navigate = mock(() => {});
    const restricted = makeNotification({
      kind: 'workspace_share',
      source: 'workspace',
      isRestricted: true,
      target: { type: 'asset', id: 'asset-42', parentId: null },
    });
    expect(openNotificationTarget(restricted, navigate)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('openNotificationTarget for a meeting invite', () => {
  it('sets the active meeting id, then opens the meetings module without an id', () => {
    setActiveMeetingId(null);
    const calls: unknown[][] = [];
    const navigate = (module: string, entityId?: string) => {
      calls.push([module, entityId, getMeetingsNavSnapshot().activeMeetingId]);
    };

    const invite = makeNotification({
      kind: 'meeting_invited',
      source: 'calls',
      target: { type: 'meeting', id: 'm-42', parentId: null },
    });
    expect(openNotificationTarget(invite, navigate)).toBe(true);
    // The id is already set when the module opens, so the list does not need the id in its first page.
    expect(calls).toEqual([['meetings', undefined, 'm-42']]);
    expect(getMeetingsNavSnapshot().activeMeetingId).toBe('m-42');
    setActiveMeetingId(null);
  });

  it('opens nothing for a restricted invite and leaves the active meeting alone', () => {
    setActiveMeetingId('m-7');
    const navigate = mock(() => {});
    const restricted = makeNotification({
      kind: 'meeting_invited',
      source: 'calls',
      isRestricted: true,
      target: null,
    });
    expect(openNotificationTarget(restricted, navigate)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(getMeetingsNavSnapshot().activeMeetingId).toBe('m-7');
    setActiveMeetingId(null);
  });

  it('opens the document of a comment and of a body mention in the workspace', () => {
    const navigate = mock(() => {});
    const comment = makeNotification({
      kind: 'docs_comment_reply',
      source: 'docs',
      target: { type: 'doc_comment', id: 'comment-1', parentId: 'doc-1' },
    });
    const mention = makeNotification({
      kind: 'docs_mention',
      source: 'docs',
      target: { type: 'asset', id: 'doc-2', parentId: null },
    });

    expect(openNotificationTarget(comment, navigate)).toBe(true);
    expect(navigate).toHaveBeenLastCalledWith('workspace', 'doc-1');
    expect(openNotificationTarget(mention, navigate)).toBe(true);
    expect(navigate).toHaveBeenLastCalledWith('workspace', 'doc-2');

    navigate.mockClear();
    const orphan = { ...comment, target: { type: 'doc_comment', id: 'comment-1', parentId: null } };
    expect(openNotificationTarget(orphan, navigate)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('a comment on a document', () => {
  it('asks the editor to open the thread of that comment, and opens the document', () => {
    const navigate = mock(() => {});
    const target = { type: 'doc_comment', id: 'comment-4', parentId: 'doc-2' };

    expect(openNotificationTarget(makeNotification({ kind: 'docs_comment_reply', target }), navigate)).toBe(true);
    expect(navigate).toHaveBeenCalledWith('workspace', 'doc-2');
    expect(takeCommentRequest('doc-other')).toBeNull();
    expect(takeCommentRequest('doc-2')).toBe('comment-4');
    // Once opened, it does not open again.
    expect(takeCommentRequest('doc-2')).toBeNull();
  });
});

describe('openNotificationTarget for a work_item', () => {
  it('queues the work item and opens Work, while ignoring restricted rows', () => {
    clearPendingWorkItem();
    const navigate = mock(() => {});
    const item = makeNotification({
      kind: 'work_assigned',
      source: 'work',
      target: { type: 'work_item', id: 'wrk-42', parentId: null },
    });

    expect(openNotificationTarget(item, navigate)).toBe(true);
    expect(navigate).toHaveBeenCalledWith('tasks');
    expect(snapshotPendingWorkItem()?.id).toBe('wrk-42');

    clearPendingWorkItem();
    navigate.mockClear();
    expect(openNotificationTarget({ ...item, isRestricted: true, target: null }, navigate)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(snapshotPendingWorkItem()).toBeNull();
  });
});
