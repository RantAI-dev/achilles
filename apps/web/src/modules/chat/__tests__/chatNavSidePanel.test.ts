import { afterEach, describe, expect, test } from 'bun:test';
import { chatNav } from '../state/chatNav';

afterEach(() => chatNav.reset());

describe('chatNav.closeSidePanel', () => {
  test('closes group info so Escape does not close the room', () => {
    chatNav.setGroupInfoOpen(true);
    expect(chatNav.closeSidePanel()).toBe(true);
    expect(chatNav.getSnapshot().groupInfoOpen).toBe(false);
  });

  test('closes the pins panel', () => {
    chatNav.setPinsOpen(true);
    expect(chatNav.closeSidePanel()).toBe(true);
    expect(chatNav.getSnapshot().pinsOpen).toBe(false);
  });

  test('reports false when no side panel is open', () => {
    expect(chatNav.closeSidePanel()).toBe(false);
  });
});
