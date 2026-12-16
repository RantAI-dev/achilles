/**
 * A voice message is an ordinary audio attachment. Its length travels in the file name
 * ("Voice message 1.05.m4a"), so every reader knows it before the sound has loaded.
 */
const FILENAME = /^Voice message (\d{1,3})\.([0-5]\d)\.[a-z0-9]{2,5}$/;
/** The server words a message without text as "Sent a file: <filename>". */
/** Only at the start of the text or right after a "Label: " prefix, never in the middle of a sentence. */
const PREVIEW = /(^|: )Sent a file: (Voice message \d{1,3}\.[0-5]\d\.[a-z0-9]{2,5})$/;

export function formatVoiceTime(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export function voiceFilename(seconds: number, extension: string): string {
  return `Voice message ${formatVoiceTime(Math.max(1, seconds)).replace(':', '.')}.${extension}`;
}

/** The length of a voice message in seconds, or `null` for every other attachment. */
export function voiceSeconds(attachment: { filename: string; contentType: string }): number | null {
  if (!attachment.contentType.startsWith('audio/')) return null;
  const match = FILENAME.exec(attachment.filename);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** "Sent a file: Voice message 0.14.m4a" as people read it: "Voice message · 0:14". Other text is unchanged. */
export function readablePreview(text: string): string {
  return text.replace(PREVIEW, (_, lead: string, filename: string) => {
    const match = FILENAME.exec(filename)!;
    return `${lead}Voice message · ${formatVoiceTime(Number(match[1]) * 60 + Number(match[2]))}`;
  });
}
