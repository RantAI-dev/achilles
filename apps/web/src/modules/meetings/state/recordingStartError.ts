import { formatUserFacingError, isApiError } from '../../../api/errors';

export function formatRecordingStartError(err: unknown): string {
  if (isApiError(err, 'recording_busy') && err.retryAfterSeconds !== null && err.retryAfterSeconds > 0) {
    const seconds = Math.ceil(err.retryAfterSeconds);
    if (seconds < 60) {
      return `Another meeting is being recorded right now. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
    }
    const minutes = Math.round(seconds / 60);
    if (minutes <= 1) {
      return 'Another meeting is being recorded right now. Try again in about a minute.';
    }
    return `Another meeting is being recorded right now. Try again in about ${minutes} minutes.`;
  }
  return formatUserFacingError(err, 'Could not start recording. Please try again.');
}
