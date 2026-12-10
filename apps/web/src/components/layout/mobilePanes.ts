import type { ModuleId } from '../../types/achilles';

export interface MobilePaneState {
  chatConversationOpen: boolean;
  meetingOpen: boolean;
}

export interface MobilePaneClasses {
  /** Classes for the module list panel, or undefined when the module has none to change. */
  sidebar: string | undefined;
  /** Classes for the module page beside it. */
  main: string;
}

/**
 * On a phone only one pane shows at a time: the list when nothing is open, the page when something
 * is. Below `md` the page would otherwise be a sliver beside the list. The calendar instead floats
 * its menu over the page as a drawer, because the rooms column and the timeline both need the width.
 * Desktop keeps both panes.
 */
export function mobilePaneClasses(
  module: ModuleId | null,
  { chatConversationOpen, meetingOpen }: MobilePaneState
): MobilePaneClasses {
  if (module === 'chat') {
    return chatConversationOpen
      ? { sidebar: 'max-md:hidden', main: '' }
      : { sidebar: 'max-md:flex-1 max-md:w-auto', main: 'max-md:hidden' };
  }
  if (module === 'meetings') {
    return meetingOpen
      ? { sidebar: 'max-md:hidden', main: '' }
      : { sidebar: 'max-md:flex-1 max-md:w-auto', main: 'max-md:hidden' };
  }
  if (module === 'calendar') {
    // On a phone the menu floats over the page as a drawer, so the rooms column keeps its width;
    // closed it is 0 wide (the shell's width var), which the same absolute position covers.
    return {
      sidebar: 'max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-lg',
      main: '',
    };
  }
  return { sidebar: undefined, main: '' };
}
