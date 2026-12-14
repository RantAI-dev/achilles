import { describe, expect, it } from 'bun:test';
import { mobilePaneClasses } from '../mobilePanes';

const NONE = { chatConversationOpen: false, meetingOpen: false };

describe('mobilePaneClasses', () => {
  it('chat shows the conversation list full width when no conversation is open', () => {
    expect(mobilePaneClasses('chat', NONE)).toEqual({
      sidebar: 'max-md:flex-1 max-md:w-auto max-md:[&>aside]:bg-background',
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

  it('calendar leaves its page full width: its menu opens as a sheet on a phone', () => {
    expect(mobilePaneClasses('calendar', NONE)).toEqual({ sidebar: undefined, main: '' });
  });

  it('ignores the chat and meeting state for other modules', () => {
    expect(mobilePaneClasses('tasks', { chatConversationOpen: true, meetingOpen: true })).toEqual({
      sidebar: undefined,
      main: '',
    });
  });
});
