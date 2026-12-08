// The one rule for where call buttons show. Cross-org calls (an `ext_dm` or an external group) get
// their web part in a later change; that change edits this function and nothing else.

/** The fields of a conversation the rule reads. */
export interface CallableConversation {
  kind: 'channel' | 'dm' | 'ext_dm';
  isExternal: boolean;
  archivedAt: string | null;
}

/** True when the header or profile card may offer an audio or video call into this conversation. */
export function canOfferCall(conversation: CallableConversation): boolean {
  if (conversation.isExternal || conversation.kind === 'ext_dm') return false;
  return conversation.archivedAt === null;
}
