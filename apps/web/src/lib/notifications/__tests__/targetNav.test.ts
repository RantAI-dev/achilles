import { describe, expect, it, mock } from 'bun:test';
import type { NotificationView } from '../../../components/notifications/types';
import { chatNav } from '../../../modules/chat/state/chatNav';
import { getMeetingsNavSnapshot, setActiveMeetingId } from '../../../modules/meetings/state/meetingsNav';
import { openNotificationTarget, shouldToastNotification } from '../targetNav';
import {
  clearWorkspaceAssetRequest,
  getWorkspaceAssetRequest,
} from '../../../modules/workspace/drive/workspaceNav';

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
  it('asks the workspace nav for the file, then opens the module without an entity id', () => {
    clearWorkspaceAssetRequest();
    const calls: unknown[][] = [];
    const navigate = (module: string, entityId?: string) => {
      calls.push([module, entityId, getWorkspaceAssetRequest()]);
    };

    const share = makeNotification({
      kind: 'workspace_share',
      source: 'workspace',
      target: { type: 'asset', id: 'asset-42', parentId: null },
    });
    expect(openNotificationTarget(share, navigate)).toBe(true);
    // The server id never goes through navigateToEntity: the module is opened bare.
    expect(calls).toEqual([['workspace', undefined, 'asset-42']]);
    expect(getWorkspaceAssetRequest()).toBe('asset-42');
    clearWorkspaceAssetRequest();
  });

  it('opens nothing for a restricted share and asks for no file', () => {
    clearWorkspaceAssetRequest();
    const navigate = mock(() => {});
    const restricted = makeNotification({
      kind: 'workspace_share',
      source: 'workspace',
      isRestricted: true,
      target: { type: 'asset', id: 'asset-42', parentId: null },
    });
    expect(openNotificationTarget(restricted, navigate)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(getWorkspaceAssetRequest()).toBeNull();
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
});
