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
 * is. Below `md` the page would otherwise be a sliver beside the list. Every other module's menu
 * opens in the side drawer on a phone (see phone/phoneModuleMenu.ts). Desktop keeps both panes.
 */
export function mobilePaneClasses(
  module: ModuleId | null,
  { chatConversationOpen, meetingOpen }: MobilePaneState
): MobilePaneClasses {
  if (module === 'chat') {
    return chatConversationOpen
      ? { sidebar: 'max-md:hidden', main: '' }
      : { sidebar: 'max-md:flex-1 max-md:w-auto max-md:[&>aside]:bg-background', main: 'max-md:hidden' };
  }
  if (module === 'meetings') {
    return meetingOpen
      ? { sidebar: 'max-md:hidden', main: '' }
      : { sidebar: 'max-md:flex-1 max-md:w-auto', main: 'max-md:hidden' };
  }
  return { sidebar: undefined, main: '' };
}
