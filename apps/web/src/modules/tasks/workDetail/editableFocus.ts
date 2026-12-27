// Helpers for detecting editable focus targets so Escape does not close drawers/dialogs mid-edit.

export function isContentEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  return Boolean(el.closest('[contenteditable="true"], [contenteditable=""]'));
}

export function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  ) {
    return true;
  }
  return isContentEditableElement(el);
}
