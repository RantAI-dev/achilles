import { describe, expect, test } from 'bun:test';
import { SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, isSidebarSnapPoint, snapSidebarWidth } from '../sidebarWidth';

describe('module menu width', () => {
  test('a width close to a snap point lands on it', () => {
    expect(snapSidebarWidth(SIDEBAR_DEFAULT + 9)).toBe(SIDEBAR_DEFAULT);
    expect(snapSidebarWidth(310)).toBe(320);
    expect(isSidebarSnapPoint(320)).toBe(true);
  });

  test('a width between snap points stays where it was dragged', () => {
    expect(snapSidebarWidth(286)).toBe(286);
    expect(isSidebarSnapPoint(286)).toBe(false);
  });

  test('the width never leaves the allowed range', () => {
    expect(snapSidebarWidth(40)).toBe(SIDEBAR_MIN);
    expect(snapSidebarWidth(900)).toBe(SIDEBAR_MAX);
  });
});
