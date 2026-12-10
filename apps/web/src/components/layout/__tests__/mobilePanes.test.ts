import { describe, expect, it } from 'bun:test';
import { mobilePaneClasses } from '../mobilePanes';

const NONE = { chatConversationOpen: false, meetingOpen: false };

describe('mobilePaneClasses', () => {
  it('chat shows the conversation list full width when no conversation is open', () => {
    expect(mobilePaneClasses('chat', NONE)).toEqual({
      sidebar: 'max-md:flex-1 max-md:w-auto',
      main: 'max-md:hidden',
    });
  });

  it('chat hides the list and shows the conversation when one is open', () => {
    expect(mobilePaneClasses('chat', { ...NONE, chatConversationOpen: true })).toEqual({
      sidebar: 'max-md:hidden',
      main: '',
    });
  });

  it('meetings shows the list full width, and hides the page, when no meeting is open', () => {
    expect(mobilePaneClasses('meetings', NONE)).toEqual({
      sidebar: 'max-md:flex-1 max-md:w-auto',
      main: 'max-md:hidden',
    });
  });

  it('meetings hides the list and shows the meeting stage when a meeting is open', () => {
    expect(mobilePaneClasses('meetings', { ...NONE, meetingOpen: true })).toEqual({
      sidebar: 'max-md:hidden',
      main: '',
    });
  });

  it('calendar floats the module menu over the page as a phone drawer, keeping the page full width', () => {
    expect(mobilePaneClasses('calendar', NONE)).toEqual({
      sidebar: 'max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-lg',
      main: '',
    });
  });

  it('ignores the chat and meeting state for other modules', () => {
    expect(mobilePaneClasses('tasks', { chatConversationOpen: true, meetingOpen: true })).toEqual({
      sidebar: undefined,
      main: '',
    });
  });
});
