/** The fields of an attachment that its preview names. */
type PreviewAttachment = { filename: string; contentType: string };

/**
 * Shared by the demo transport and the live chat list, so both doors word attachments alike.
 * Attachment-only message previews from docs/notifications.md: a trimmed-empty body names the
 * attachments instead. Cut to 140 chars downstream by the store's `trimPreview`.
 */
export function attachmentNotificationPreview(attachments: readonly PreviewAttachment[]): string | null {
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

/**
 * The conversation list's text for a message, mirroring the server's `attachmentPreview`: the attachment
 * preview for a message whose body is blank, otherwise `null` (the list shows the body).
 */
export function listAttachmentPreview(body: string, attachments: readonly PreviewAttachment[]): string | null {
  return body.trim() === '' ? attachmentNotificationPreview(attachments) : null;
}

/** The notification preview for a chat message: its body, or the attachment preview when empty. */
export function messageNotificationPreview(
  body: string,
  attachments: readonly PreviewAttachment[]
): string | null {
  if (body.trim() !== '') return body;
  return attachmentNotificationPreview(attachments);
}
