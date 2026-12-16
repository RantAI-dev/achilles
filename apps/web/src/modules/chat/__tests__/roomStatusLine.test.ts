import { describe, expect, it } from 'bun:test';
import type { Conversation, Member } from '../../../api/clients/chat';
import type { UserProfile } from '../../../types/achilles';
import { roomStatusLine } from '../roomStatusLine';

const person = (id: string, status: string) => [id, { id, status } as UserProfile] as const;
const users = new Map([person('a', 'available'), person('b', 'available'), person('c', 'ooo')]);
const members = (...ids: string[]) => ids.map((userId) => ({ userId }) as Member);
const room = (over: Partial<Conversation>) => ({ kind: 'channel', peer: null, ...over }) as Conversation;

describe('roomStatusLine', () => {
  it('counts a group and who is available, leaving out people it cannot see', () => {
    expect(roomStatusLine(room({}), members('a', 'b', 'c', 'outside'), users, true)).toBe('4 members · 2 available');
    expect(roomStatusLine(room({}), members('c'), users, true)).toBe('1 member');
  });

  it('is empty while the members load', () => {
    expect(roomStatusLine(room({}), [], users, true)).toBe('');
  });

  it('shows the other person’s status in a direct message', () => {
    const peer = { userId: 'c' } as Conversation['peer'];
    expect(roomStatusLine(room({ kind: 'dm', peer }), [], users, true)).toBe('Out of Office');
    expect(roomStatusLine(room({ kind: 'ext_dm', peer }), [], users, true)).toBe('External Contact');
  });

  it('shows only the size of a group, and no status for a person, without presence', () => {
    expect(roomStatusLine(room({}), members('a', 'b', 'c'), users, false)).toBe('3 members');
    const peer = { userId: 'a' } as Conversation['peer'];
    expect(roomStatusLine(room({ kind: 'dm', peer }), [], users, false)).toBe('');
  });
});
