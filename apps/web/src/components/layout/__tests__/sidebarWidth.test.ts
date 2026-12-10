import { describe, expect, test } from 'bun:test';
import { SIDEBAR_DEFAULT, SIDEBAR_KEY_STEP, SIDEBAR_MAX, SIDEBAR_MIN, isSidebarSnapPoint, snapSidebarWidth, stepSidebarWidth } from '../sidebarWidth';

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

  test('arrow keys stop at the minimum and maximum instead of stepping past them', () => {
    expect(stepSidebarWidth(SIDEBAR_MAX, 1)).toBe(SIDEBAR_MAX);
    expect(stepSidebarWidth(SIDEBAR_MAX - 4, 1)).toBe(SIDEBAR_MAX);
    expect(stepSidebarWidth(SIDEBAR_MIN, -1)).toBe(SIDEBAR_MIN);
    expect(stepSidebarWidth(SIDEBAR_MIN + 4, -1)).toBe(SIDEBAR_MIN);
  });

  test('arrow keys step past a snap point instead of sticking to it', () => {
    expect(stepSidebarWidth(SIDEBAR_DEFAULT, 1)).toBe(SIDEBAR_DEFAULT + SIDEBAR_KEY_STEP);
    expect(stepSidebarWidth(320, -1)).toBe(320 - SIDEBAR_KEY_STEP);
  });
});
