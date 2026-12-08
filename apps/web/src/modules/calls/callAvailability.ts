// The one rule for where call buttons show. A DM, an ext_dm and a group, in-org or external, all take
// calls; the server refuses a blocked or inactive ext_dm pair, and the toast shows its message.

/** The fields of a conversation the rule reads. */
export interface CallableConversation {
  kind: 'channel' | 'dm' | 'ext_dm';
  isExternal: boolean;
  archivedAt: string | null;
}

/** True when the header or profile card may offer an audio or video call into this conversation. */
export function canOfferCall(conversation: CallableConversation): boolean {
  return conversation.archivedAt === null;
}
