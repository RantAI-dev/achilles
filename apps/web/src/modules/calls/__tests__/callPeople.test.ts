import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { Conversation, Member } from '../../../api/clients/chat';
import { chatKeys } from '../../../api/queries/chatKeys';
import { cachedNameOf } from '../callPeople';

const EPOCH = 0;
const SAM_ID = 'sam-rivera-external';

function clientWith(conversations: Conversation[], membersById: Record<string, Member[]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(chatKeys.conversations(EPOCH), conversations);
  for (const [id, members] of Object.entries(membersById)) {
    client.setQueryData(chatKeys.members(EPOCH, id), members);
  }
  return client;
}

const extDm = {
  id: 'ext-dm-sam',
  kind: 'ext_dm',
  peer: { userId: SAM_ID, displayName: 'Sam Rivera' },
} as unknown as Conversation;

const group = {
  id: 'group-1',
  kind: 'channel',
  peer: null,
} as unknown as Conversation;

const member = (userId: string, displayName: string) =>
  ({ userId, displayName, isExternal: true }) as unknown as Member;

describe('cachedNameOf', () => {
  it('takes an external peer name from a cached ext_dm', () => {
    expect(cachedNameOf(clientWith([extDm]), EPOCH, SAM_ID)).toBe('Sam Rivera');
  });

  it('takes an external member name from a cached member list', () => {
    const client = clientWith([group], { 'group-1': [member(SAM_ID, 'Sam Rivera')] });
    expect(cachedNameOf(client, EPOCH, SAM_ID)).toBe('Sam Rivera');
  });

  it('prefers the peer name over a member name', () => {
    const client = clientWith([extDm, group], { 'group-1': [member(SAM_ID, 'S. Rivera')] });
    expect(cachedNameOf(client, EPOCH, SAM_ID)).toBe('Sam Rivera');
  });

  it('returns null when nothing cached names the user', () => {
    expect(cachedNameOf(clientWith([extDm]), EPOCH, 'nobody')).toBeNull();
    expect(cachedNameOf(new QueryClient(), EPOCH, SAM_ID)).toBeNull();
  });
});
