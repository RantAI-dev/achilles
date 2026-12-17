/**
 * Where app toasts appear: top right, level with the 48px top bar, over its search, bell and
 * Copilot for the few seconds a toast lasts. On a phone they stay at the top, under the floating
 * round buttons (index.css adds the safe area), clear of the tab bar, composer and New chat below.
 *
 * Inside the content panel a toast covered something people use right after an action: top left sat
 * on Chat's search and filter chips, top right below the bar on the page header's New and Share.
 * The bar's right end holds only app-wide icons. Bottom right read as neither here nor there.
 */
export const TOASTER_PLACEMENT = {
  position: 'top-right',
  offset: { top: 5, right: 8 },
  mobileOffset: { top: 60, left: 12, right: 12 },
} as const;

/**
 * Sonner switches to its own mobile rules at 600 px, but the app's phone layout starts at 48rem
 * (`PHONE_QUERY`). Between the two the round "Search chats" button sits top right, so the toaster
 * takes the phone offset from the app's own breakpoint, not sonner's.
 */
export const PHONE_TOASTER_OFFSET = { top: 60, right: 12 } as const;

export const toasterPlacement = (isPhone: boolean) =>
  isPhone ? { ...TOASTER_PLACEMENT, offset: PHONE_TOASTER_OFFSET } : TOASTER_PLACEMENT;
