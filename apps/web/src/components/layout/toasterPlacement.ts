/**
 * Where app toasts appear. Top right, below the 56px top bar (`h-14`) with a 16px gap, so a toast
 * never covers the chat composer at the bottom of a conversation (W2-21). The bottom-right corner
 * was where it covered the composer's placeholder and send button.
 *
 * On small screens sonner swaps to `mobileOffset`, which defaults to 16px from every edge, so
 * without an explicit value a toast covered the top bar (including its back button) at 390px
 * (W2-24). The mobile top offset matches the desktop one so the toast clears the top bar there too,
 * while the side offsets keep the phone toast full width with a 16px margin.
 */
export const TOASTER_PLACEMENT = {
  position: 'top-right',
  offset: 72,
  mobileOffset: {
    top: 72,
    right: 16,
    bottom: 16,
    left: 16,
  },
} as const;
