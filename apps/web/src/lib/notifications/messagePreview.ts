import type { AttachmentResponse } from './chatStore';

/**
 * Attachment-only message previews from docs/notifications.md: a trimmed-empty body names the
 * attachments instead. Cut to 140 chars downstream by the store's `trimPreview`.
 */
export function attachmentNotificationPreview(attachments: readonly AttachmentResponse[]): string | null {
  if (attachments.length === 0) return null;
  const allImages = attachments.every((a) => a.contentType.startsWith('image/'));
  if (allImages) {
    return attachments.length === 1 ? 'Sent an image' : `Sent ${attachments.length} images`;
  }
  if (attachments.length === 1) {
    return `Sent a file: ${attachments[0].filename}`;
  }
  return `Sent ${attachments.length} files`;
}

/** The notification preview for a chat message: its body, or the attachment preview when empty. */
export function messageNotificationPreview(
  body: string,
  attachments: readonly AttachmentResponse[]
): string | null {
  if (body.trim() !== '') return body;
  return attachmentNotificationPreview(attachments);
}
