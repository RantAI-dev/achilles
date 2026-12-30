/**
 * Whether an action took the focus from the user: its control is gone or was disabled, so the focus fell
 * to the page. False when the user has moved on to another control, which must keep it.
 */
export function focusLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected || active.matches(':disabled');
}
