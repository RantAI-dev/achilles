/**
 * Where app toasts appear: top left, just inside the content panel (below the 48px top bar and
 * right of the 60px rail). On a phone they stay at the top, under the floating round buttons
 * (index.css adds the safe area), clear of the tab bar, composer and New chat button below.
 *
 * Top right sat on the page header's actions (Home's "Do not disturb" and "New"); bottom right
 * floated above the composer and read as neither here nor there. The top-left corner of the panel
 * holds only the page title, which a short-lived toast can cover without hiding an action.
 */
export const TOASTER_PLACEMENT = {
  position: 'top-left',
  offset: { top: 60, left: 72 },
  mobileOffset: { top: 60, left: 12, right: 12 },
} as const;
