// Pure helpers for the device chevron in the control bar, shared by the LiveKit adapter and tests.
import type { MediaDeviceKindIn, MediaDeviceOption } from './mediaSession';

/** Chrome lists these two as aliases of a real device; the list keeps only the real ones. */
const ALIAS_DEVICE_IDS = new Set(['default', 'communications']);

const UNNAMED_LABEL: Record<MediaDeviceKindIn, string> = {
  audioinput: 'Microphone',
  videoinput: 'Camera',
};

/**
 * Maps the devices the browser lists to menu options. Drops entries with no id and the `default`
 * and `communications` aliases. An unnamed device (no permission yet, so the browser hides its
 * label) becomes "Microphone N" or "Camera N", N counting the devices kept before it, from 1.
 */
export function toDeviceOptions(
  devices: ReadonlyArray<{ deviceId: string; label: string }>,
  kind: MediaDeviceKindIn
): MediaDeviceOption[] {
  const kept = devices.filter((d) => d.deviceId !== '' && !ALIAS_DEVICE_IDS.has(d.deviceId));
  return kept.map((d, index) => ({
    deviceId: d.deviceId,
    label: d.label.trim() !== '' ? d.label : `${UNNAMED_LABEL[kind]} ${index + 1}`,
  }));
}

/** LiveKit's `switchActiveDevice` resolves false when the device cannot be used; that is a failure. */
export function requireDeviceSwitched(switched: boolean): void {
  if (!switched) {
    throw new Error('Could not change the device');
  }
}
