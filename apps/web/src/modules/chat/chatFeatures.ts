/** Feature flags for PR2 message actions (threads, reactions, pins). */
export interface ChatFeatures {
  threads: boolean;
  reactions: boolean;
  pins: boolean;
}

export const chatFeatures: ChatFeatures = {
  threads: true,
  reactions: true,
  pins: true,
};
