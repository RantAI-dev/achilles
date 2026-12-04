/** Feature flags for PR2 message actions; disabled in PR1 so the hover toolbar renders nothing. */
export interface ChatFeatures {
  threads: boolean;
  reactions: boolean;
  pins: boolean;
}

export const chatFeatures: ChatFeatures = {
  threads: false,
  reactions: false,
  pins: false,
};
