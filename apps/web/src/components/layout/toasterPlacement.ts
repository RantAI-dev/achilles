/**
 * Where app toasts appear. Top right, below the 56px top bar (`h-14`) with a 16px gap, so a toast
 * never covers the chat composer at the bottom of a conversation (W2-21). The bottom-right corner
 * was where it covered the composer's placeholder and send button.
 */
export const TOASTER_PLACEMENT = {
  position: 'top-right',
  offset: 72,
} as const;
