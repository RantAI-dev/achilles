/** The sound of the marker case: 1000 Hz, half a second on and half a second off. */
export const PULSE_HZ = 1000;
const HALF_SECOND = 0.5;
const AMPLITUDE = 0.5;
const FADE_SECONDS = 0.002;

export function pulseSample(frame: number, sampleRate: number): number {
  const into = (frame / sampleRate) % (2 * HALF_SECOND);
  if (into >= HALF_SECOND) return 0;
  const edge = Math.min(into, HALF_SECOND - into) / FADE_SECONDS;
  return AMPLITUDE * Math.min(1, edge) * Math.sin(2 * Math.PI * PULSE_HZ * into);
}
