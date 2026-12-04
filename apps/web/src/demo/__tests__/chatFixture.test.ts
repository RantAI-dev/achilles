// W1-7 acceptance (plan decision 13), rewritten by the W1-9 lead: fixtures/chat.json was derived from
// SEED_CHANNELS and SEED_MESSAGES; W1-9 deletes the seed chat, so chat.json is now the only source of the
// starter chat and these tests check its facts standalone. Do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { SEED_APPROVALS } from '../../data/seedData';
import externalFixture from '../fixtures/external.json';
import usersFixture from '../fixtures/users.json';

interface ChatFixture {
  conversations: {
    id: string;
    kind: 'channel' | 'dm' | 'ext_dm';
    name: string | null;
    description: string;
    createdBy: string;
    memberIds: string[];
    unreadByUser: Record<string, number>;
  }[];
  messages: { id: string; conversationId: string; senderId: string; body: string }[];
}

const PATH = resolve(import.meta.dir, '../fixtures/chat.json');
const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const SAM = 'e0fb0203-5286-5dd5-bbbd-d46cec32ebd9';
// uuid v5 (URL namespace) of "achilles:chat:ext_dm:alex-morgan:sam-rivera".
const EXT_DM_ID = '1c622450-8b6e-5666-a4a6-82ddb08f995b';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function load(): ChatFixture {
  expect(existsSync(PATH)).toBe(true);
  return JSON.parse(readFileSync(PATH, 'utf8')) as ChatFixture;
}

const userIds = new Set(usersFixture.map((u) => u.id));

describe('fixtures/chat.json', () => {
  it('has exactly the documented keys', () => {
    const fx = load();
    expect(Object.keys(fx).sort()).toEqual(['conversations', 'messages']);
    for (const c of fx.conversations) {
      expect(Object.keys(c).sort()).toEqual(['createdBy', 'description', 'id', 'kind', 'memberIds', 'name', 'unreadByUser']);
    }
    for (const m of fx.messages) expect(Object.keys(m).sort()).toEqual(['body', 'conversationId', 'id', 'senderId']);
  });

  it('has 8 channels and 7 same-org dms, then the one ext_dm last, with valid members and unread counts', () => {
    const fx = load();
    expect(fx.conversations.filter((c) => c.kind === 'channel').length).toBe(8);
    expect(fx.conversations.filter((c) => c.kind === 'dm').length).toBe(7);
    expect(fx.conversations[fx.conversations.length - 1].kind).toBe('ext_dm');
    for (const c of fx.conversations) {
      expect(c.id).toMatch(UUID);
      expect(c.createdBy).toBe(c.memberIds[0]);
      expect(new Set(c.memberIds).size).toBe(c.memberIds.length);
      for (const id of c.memberIds) expect(userIds.has(id) || id === SAM).toBe(true);
      for (const [id, n] of Object.entries(c.unreadByUser)) {
        expect(c.memberIds).toContain(id);
        expect(Number.isInteger(n) && n >= 0).toBe(true);
      }
      if (c.kind === 'channel') {
        expect((c.name ?? '').length).toBeGreaterThan(0);
      } else {
        expect(c.name).toBeNull();
        expect(c.description).toBe('');
        expect(c.memberIds.length).toBe(2);
      }
    }
  });

  it('keeps the chat channel every seed approval links to', () => {
    const fx = load();
    const ids = new Set(fx.conversations.map((c) => c.id));
    for (const a of SEED_APPROVALS) {
      if (a.chatChannelId) expect(ids.has(a.chatChannelId)).toBe(true);
    }
  });

  it('adds one ext_dm between Alex Morgan and Sam Rivera, whose contact is accepted in external.json', () => {
    const fx = load();
    const ext = fx.conversations.filter((c) => c.kind === 'ext_dm');
    expect(ext.length).toBe(1);
    expect(ext[0]).toMatchObject({ id: EXT_DM_ID, name: null, description: '', createdBy: ALEX, memberIds: [ALEX, SAM] });
    const contact = externalFixture.contacts.find((c) => c.requesterUserId === ALEX && c.recipientUserId === SAM);
    expect(contact?.status).toBe('accepted');
    const said = fx.messages.filter((m) => m.conversationId === EXT_DM_ID);
    expect(said.length).toBeGreaterThanOrEqual(2);
    for (const m of said) {
      expect([ALEX, SAM]).toContain(m.senderId);
      expect(m.id).toMatch(UUID);
    }
    expect(new Set(said.map((m) => m.senderId)).size).toBe(2);
  });

  it('has messages only from members of their conversation, more than 20 outside the ext_dm', () => {
    const fx = load();
    const byId = new Map(fx.conversations.map((c) => [c.id, c]));
    for (const m of fx.messages) {
      expect(m.id).toMatch(UUID);
      const c = byId.get(m.conversationId);
      expect(c).toBeDefined();
      expect(c!.memberIds).toContain(m.senderId);
    }
    expect(fx.messages.filter((m) => m.conversationId !== EXT_DM_ID).length).toBeGreaterThan(20);
  });

  it('holds only bodies the API accepts and ids that are unique', () => {
    const fx = load();
    for (const m of fx.messages) {
      expect(m.body.length).toBeGreaterThan(0);
      expect(m.body.length).toBeLessThanOrEqual(4000);
      expect(m.body).toBe(m.body.trim());
      expect(/[\u0000-\u0008\u000b-\u001f\u007f]/.test(m.body)).toBe(false);
    }
    const ids = [...fx.conversations.map((c) => c.id), ...fx.messages.map((m) => m.id)];
    expect(new Set(ids).size).toBe(ids.length);
  });
});
