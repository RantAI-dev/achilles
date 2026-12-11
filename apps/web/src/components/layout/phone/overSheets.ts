/**
 * Toasts and the call card sit above the phone's sheets and pages. A tap on one is not a tap
 * outside the sheet, so it must not close it. For `onPointerDownOutside`.
 */
export function ignoreTapsAbove(e: CustomEvent<{ originalEvent: PointerEvent }>): void {
  const target = e.detail.originalEvent.target;
  if (target instanceof Element && target.closest('[data-sonner-toaster], [data-call-overlay]')) e.preventDefault();
}
