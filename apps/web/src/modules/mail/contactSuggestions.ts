import type { ExternalContact } from '../../api/clients/contacts';
import type { EmailMessage, UserProfile } from '../../types/achilles';

export interface MailContactSuggestion {
  name: string;
  email: string;
  tag: string;
}

export function buildMailContactSuggestions(params: {
  users: readonly UserProfile[];
  acceptedExternalContacts: readonly ExternalContact[];
  guestCollaboratorIds: Set<string> | null;
  isGuest: boolean;
  currentUserEmail: string;
  userEmails: readonly EmailMessage[];
  query: string;
}): MailContactSuggestion[] {
  const {
    users,
    acceptedExternalContacts,
    guestCollaboratorIds,
    isGuest,
    currentUserEmail,
    userEmails,
    query,
  } = params;

  const allowedUsers = guestCollaboratorIds
    ? users.filter((u) => guestCollaboratorIds.has(u.id))
    : users;

  const map = new Map<string, MailContactSuggestion>();
  for (const u of allowedUsers) {
    map.set(u.email.toLowerCase(), {
      name: u.name,
      email: u.email,
      tag: u.departmentName,
    });
  }

  if (!isGuest) {
    for (const c of acceptedExternalContacts) {
      const email = c.contact?.email ?? c.email;
      const key = email.toLowerCase();
      if (!map.has(key)) {
        map.set(key, {
          name: c.contact?.displayName ?? email,
          email,
          tag: c.contact?.organizationName ?? 'External',
        });
      }
    }
  }

  if (isGuest) {
    const selfLower = currentUserEmail.toLowerCase();
    for (const em of userEmails) {
      if (em.fromEmail.toLowerCase() !== selfLower) {
        const k = em.fromEmail.toLowerCase();
        if (!map.has(k)) {
          map.set(k, { name: em.fromName, email: em.fromEmail, tag: 'Mail Contact' });
        }
      }
      if (em.toEmail.toLowerCase() !== selfLower) {
        const k = em.toEmail.toLowerCase();
        if (!map.has(k)) {
          map.set(k, { name: em.toEmail, email: em.toEmail, tag: 'Mail Contact' });
        }
      }
    }
  }

  const all = Array.from(map.values());
  const q = query.trim().toLowerCase();
  if (!q) return all.slice(0, 6);
  return all
    .filter((c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q))
    .slice(0, 6);
}
