/**
 * On a phone the room's header and composer float over the timeline, as in iOS Messages, so the
 * timeline runs the full height and keeps room for both at its ends. `--composer-height` is the
 * composer's live height (useComposerHeight), so a reply bar never covers the last message.
 */
export const PHONE_BAR_CLEAR = 'max-md:pt-[calc(env(safe-area-inset-top)+68px)]';
export const PHONE_COMPOSER_CLEAR = 'max-md:pb-[calc(var(--composer-height,0px)+10px)]';
/** "Jump to latest" floats over the composer instead of taking a row of its own. */
export const PHONE_JUMP =
  'max-md:pointer-events-none max-md:absolute max-md:inset-x-0 max-md:bottom-[calc(var(--composer-height,0px)+8px)] max-md:z-10 max-md:*:pointer-events-auto';

/** The frosted fill of everything that floats over the timeline. */
export const PHONE_GLASS = 'bg-background/80 backdrop-blur-xl backdrop-saturate-150 shadow-(--float-shadow-sm)';

/** People in a phone's sheets: 44 px, where a desktop dialog shows the small avatar. */
export const PHONE_AVATAR = 'max-md:[&>div:first-child]:h-11 max-md:[&>div:first-child]:w-11 max-md:[&>div:first-child]:text-sm';
