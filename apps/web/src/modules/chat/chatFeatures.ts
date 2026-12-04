/**
 * Features present in the prototype UI that the W1-7 chat contract does not carry yet.
 * Gated identically in both doors (no mode branches in views).
 */
export const CHAT_FEATURES = {
  reactions: false,
  approvalCards: false,
  agentProposalCards: false,
  agentsInChat: false,
  agentDms: false,
  summarizeThread: false,
  linkPreviews: false,
  pinnedAssets: false,
  reportIssue: false,
  buzzUrgent: false,
  convertToTask: false,
} as const;
