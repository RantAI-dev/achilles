/**
 * Where app toasts appear. On desktop: top right, below the 56px top bar (`h-14`) with a 16px gap,
 * so a toast never covers the chat composer at the bottom of a conversation (W2-21). The
 * bottom-right corner was where it covered the composer's placeholder and send button.
 *
 * On small screens (under 600px) the toast flips to the bottom, above the composer: a top toast
 * covered the open conversation's header back button and the list's title, and the previous top
 * offset was not even applied there, because sonner switches to `mobileOffset` (16px by default)
 * on narrow screens (W2-24). The chip offset clears the 138px composer plus a 16px gap; the flip
 * itself lives in `index.css`, since sonner positions by its data attributes.
 */
export const MOBILE_TOAST_COMPOSER_CLEARANCE = 154;

export const TOASTER_PLACEMENT = {
  position: 'top-right',
  offset: 72,
  mobileOffset: {
    bottom: MOBILE_TOAST_COMPOSER_CLEARANCE,
  },
} as const;
