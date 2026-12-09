/**
 * Where app toasts appear: bottom right at every width, lifted above the tallest mounted composer.
 *
 * A top-right toast sat on the page header's actions (Home's "Do not disturb" and "New"), and on
 * small screens it covered the open conversation's back button (W2-24). Bottom right on its own
 * covered the chat composer's send button (W2-21), so `index.css` lifts the toaster by the
 * composer's live height (`--composer-height`, published by `useComposerHeight`) plus a gap.
 * Pages without a composer keep the plain 16px edge offset.
 */
export const TOASTER_PLACEMENT = {
  position: 'bottom-right',
  offset: 16,
} as const;
