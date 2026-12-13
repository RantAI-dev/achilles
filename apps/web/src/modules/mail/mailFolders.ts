import type { MailFolder } from '../../types/achilles';

export const MAIL_FOLDER_LABEL: Record<MailFolder, string> = {
  inbox: 'Inbox',
  starred: 'Starred',
  sent: 'Sent',
  drafts: 'Drafts',
  archive: 'Archive',
};
