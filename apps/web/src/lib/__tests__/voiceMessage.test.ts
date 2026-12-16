import { describe, expect, it } from 'bun:test';
import { readablePreview, voiceFilename, voiceSeconds } from '../voiceMessage';

describe('voice message names', () => {
  it('carries the length through the file name', () => {
    expect(voiceFilename(64.6, 'm4a')).toBe('Voice message 1.05.m4a');
    expect(voiceSeconds({ filename: 'Voice message 1.05.m4a', contentType: 'audio/mp4' })).toBe(65);
    // A slip of the finger still reads as a length.
    expect(voiceFilename(0.2, 'webm')).toBe('Voice message 0.01.webm');
  });

  it('leaves every other file alone', () => {
    expect(voiceSeconds({ filename: 'song.mp3', contentType: 'audio/mpeg' })).toBeNull();
    expect(voiceSeconds({ filename: 'Voice message 0.14.m4a', contentType: 'text/html' })).toBeNull();
  });

  it('reads the server wording as people say it', () => {
    expect(readablePreview('Sent a file: Voice message 0.14.m4a')).toBe('Voice message · 0:14');
    expect(readablePreview('In thread: You: Sent a file: Voice message 12.03.webm')).toBe('In thread: You: Voice message · 12:03');
    expect(readablePreview('He said Sent a file: Voice message 0.14.m4a')).toBe('He said Sent a file: Voice message 0.14.m4a');
    expect(readablePreview('Sent a file: plan.pdf')).toBe('Sent a file: plan.pdf');
  });
});
