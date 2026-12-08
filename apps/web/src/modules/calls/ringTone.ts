// The loud ring: a two-note tone made with WebAudio, so there is no audio file to ship. A browser that
// blocks audio before a gesture leaves the visual ring alone.
const NOTE_HZ = [660, 880] as const;
const PERIOD_MS = 2400;

type AudioCtor = typeof AudioContext;

function audioContextCtor(): AudioCtor | null {
  const g = globalThis as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

/** Starts the ring and returns the function that stops it. */
export function startRingTone(): () => void {
  const Ctor = audioContextCtor();
  if (!Ctor) return () => {};
  let ctx: AudioContext;
  try {
    ctx = new Ctor();
  } catch {
    return () => {};
  }

  const play = () => {
    try {
      void ctx.resume().catch(() => {});
      NOTE_HZ.forEach((hz, i) => {
        const at = ctx.currentTime + i * 0.25;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = hz;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.2, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
        osc.connect(gain).connect(ctx.destination);
        osc.start(at);
        osc.stop(at + 0.25);
      });
    } catch {
      // Audio that the browser refuses to play is not an error for the call.
    }
  };

  play();
  const timer = setInterval(play, PERIOD_MS);
  return () => {
    clearInterval(timer);
    void ctx.close().catch(() => {});
  };
}
