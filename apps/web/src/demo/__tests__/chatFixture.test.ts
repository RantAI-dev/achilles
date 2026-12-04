// W1-7 acceptance (plan decision 13): fixtures/chat.json is derived from SEED_CHANNELS and
// SEED_MESSAGES with fixed rules, so `seed-dev` loads the same starter chat the demo shows. Written by
// the lead before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { SEED_CHANNELS, SEED_MESSAGES } from '../../data/seedData';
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
const humanChannels = SEED_CHANNELS.filter(
  (c) => c.kind === 'channel' || (c.agentDmId === undefined && c.memberIds.length === 2 && c.memberIds.every((id) => userIds.has(id))),
);

describe('fixtures/chat.json', () => {
  it('has exactly the documented keys', () => {
    const fx = load();
    expect(Object.keys(fx).sort()).toEqual(['conversations', 'messages']);
    for (const c of fx.conversations) {
      expect(Object.keys(c).sort()).toEqual(['createdBy', 'description', 'id', 'kind', 'memberIds', 'name', 'unreadByUser']);
    }
    for (const m of fx.messages) expect(Object.keys(m).sort()).toEqual(['body', 'conversationId', 'id', 'senderId']);
  });

  it('keeps every seed channel and human dm with its seedData id, in seedData order, then the one ext_dm', () => {
    const fx = load();
    expect(fx.conversations.map((c) => c.id)).toEqual([...humanChannels.map((c) => c.id), EXT_DM_ID]);
    for (const [i, seed] of humanChannels.entries()) {
      const c = fx.conversations[i];
      expect(c.kind).toBe(seed.kind);
      expect(c.memberIds).toEqual(seed.memberIds);
      expect(c.createdBy).toBe(seed.memberIds[0]);
      if (seed.kind === 'channel') {
        expect(c.name).toBe(seed.name);
        expect(c.description).toBe(seed.description);
      } else {
        expect(c.name).toBeNull();
        expect(c.description).toBe('');
      }
      const unread = Object.fromEntries(Object.entries(seed.unreadByUser).filter(([id]) => seed.memberIds.includes(id)));
      expect(c.unreadByUser).toEqual(unread);
    }
    expect(fx.conversations.filter((c) => c.kind === 'channel').length).toBe(SEED_CHANNELS.filter((c) => c.kind === 'channel').length);
    expect(fx.conversations.filter((c) => c.kind === 'dm').length).toBe(7);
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

  it('keeps every human message of a kept conversation, in seedData order, with content as body', () => {
    const fx = load();
    const kept = new Map(humanChannels.map((c) => [c.id, c]));
    const expected = SEED_MESSAGES.filter((m) => {
      const channel = kept.get(m.channelId);
      return channel !== undefined && m.senderAgentId === undefined && userIds.has(m.senderId) && channel.memberIds.includes(m.senderId);
    }).map((m) => ({ id: m.id, conversationId: m.channelId, senderId: m.senderId, body: m.content.trim() }));
    expect(expected.length).toBeGreaterThan(20);
    expect(fx.messages.filter((m) => m.conversationId !== EXT_DM_ID)).toEqual(expected);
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
