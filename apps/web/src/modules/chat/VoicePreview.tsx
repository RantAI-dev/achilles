import React from 'react';
import { Mic } from 'lucide-react';
import { readablePreview } from '../../lib/voiceMessage';

/** One line about a message, with the mic in front of "Voice message · 0:14". Other text shows as it is. */
export const VoicePreview: React.FC<{ text: string }> = ({ text }) => {
  const readable = readablePreview(text);
  if (readable === text) return <>{text}</>;
  const at = readable.lastIndexOf('Voice message');
  return (
    <>
      {readable.slice(0, at)}
      <Mic aria-hidden="true" className="mr-1 inline-block size-[1.1em] align-[-0.15em]" />
      {readable.slice(at)}
    </>
  );
};
