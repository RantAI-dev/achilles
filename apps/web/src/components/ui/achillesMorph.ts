import { EYE_POINTS, RING_POINTS, SHAPES, type AchillesMood, type AchillesShape } from './achillesShapes';

/** One turn of the loader; `ac-spin` in achilles-character.css runs at the same pace. */
export const SPIN_MS = 1000;
/** How long after one character leaves another may carry on from it. */
const HAND_OVER_MS = 400;
/** Characters further apart than this are separate ones, like the one in the list and the one in the room. */
const HAND_OVER_PX = 240;

const EYE_VALUES = EYE_POINTS * 2 + 1;
const EYES_AT = RING_POINTS * 2;
const TILT = EYES_AT + EYE_VALUES * 2;
const TURN = TILT + 1;
const COUNT = TURN + 1;

/** Every number of a shape in one list: the ring, each eye with its width, the tilt, the turn. */
export function shapeValues(shape: AchillesShape): number[] {
  return [...shape.ring.flat(), ...shape.eyes.flatMap((eye) => [...eye.points.flat(), eye.width]), shape.tilt, 0];
}

// The ring is a little softer halfway round, so it flows into a shape instead of scaling into it.
const SPRING = Array.from({ length: COUNT }, (_, i): readonly [stiffness: number, damping: number] => {
  if (i >= TILT) return [170, 23];
  if (i >= EYES_AT) return [430, 32];
  const soft = Math.sin((Math.PI * (i >> 1)) / (RING_POINTS - 1));
  return [360 - 110 * soft, 30 - 5 * soft];
});

let left: { values: number[]; box: DOMRect; at: number; spinning: boolean } | null = null;

/** The angle the CSS loop is at; it follows the clock, so every loader on screen agrees. */
const spinAngle = () => ((performance.now() % SPIN_MS) / SPIN_MS) * 360;
/** A turn that is the same angle but only has forward left to go, from at most a turn back up to zero. */
export const forward = (turn: number) => ((turn % 360) - 360) % 360;
const prefersStill = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/**
 * Bends the strokes inside `frame` from shape to shape with springs. Frames run only while something
 * moves: spinning and the small idle loops are CSS, which keeps going while the page is busy.
 */
export class AchillesMorph {
  private values: number[];
  private readonly speeds = new Array<number>(COUNT).fill(0);
  private targets: number[];
  private mood: AchillesMood | null = null;
  private frameId = 0;
  private last = 0;
  private readonly svg: SVGSVGElement;
  private readonly root: SVGGElement;
  private readonly paths: SVGPathElement[];
  private readonly frame: HTMLElement;

  constructor(frame: HTMLElement) {
    this.frame = frame;
    this.svg = frame.querySelector('svg')!;
    this.root = this.svg.querySelector<SVGGElement>('.ac-root')!;
    this.paths = [...this.svg.querySelectorAll<SVGPathElement>('path')];
    this.values = shapeValues(SHAPES.idle);
    this.targets = [...this.values];
    this.carryOn();
  }

  /** A character that just left hands over its shape and place, so a step change reads as one character. */
  private carryOn() {
    const from = left;
    left = null;
    if (!from || performance.now() - from.at > HAND_OVER_MS || prefersStill()) return;
    const box = this.frame.getBoundingClientRect();
    if (box.width === 0) return;
    const x = from.box.x + from.box.width / 2 - (box.x + box.width / 2);
    const y = from.box.y + from.box.height / 2 - (box.y + box.height / 2);
    if (Math.hypot(x, y) > HAND_OVER_PX) return;
    this.values = from.values;
    if (from.spinning) this.speeds[TURN] = 360_000 / SPIN_MS;
    this.frame.animate?.(
      [{ transform: `translate(${x}px, ${y}px) scale(${from.box.width / box.width})` }, { transform: 'none' }],
      { duration: 360, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }
    );
  }

  to(mood: AchillesMood) {
    if (mood === this.mood) return;
    const wasSpinning = this.mood === 'loading';
    this.mood = mood;
    this.targets = shapeValues(SHAPES[mood]);
    const spins = mood === 'loading';
    this.svg.style.animationDelay = spins ? `-${Math.round(performance.now() % SPIN_MS)}ms` : '';
    cancelAnimationFrame(this.frameId);
    if (prefersStill()) {
      this.values = [...this.targets];
      this.speeds.fill(0);
      this.draw();
      return;
    }
    // The CSS loop starts and stops at once; the turn takes up the difference and eases it out.
    if (spins) {
      this.values[TURN] = forward(this.values[TURN]! - spinAngle());
      this.speeds[TURN] = 0;
    }
    else if (wasSpinning) {
      this.values[TURN] = forward(this.values[TURN]! + spinAngle());
      this.speeds[TURN] = 360_000 / SPIN_MS;
    }
    this.draw();
    this.last = performance.now();
    this.frameId = requestAnimationFrame(this.tick);
  }

  /** Stops, and leaves the shape behind for the next character. */
  leave() {
    cancelAnimationFrame(this.frameId);
    const box = this.frame.getBoundingClientRect();
    left = null;
    if (box.width === 0) return;
    const values = [...this.values];
    const spinning = this.mood === 'loading';
    if (spinning) values[TURN] = forward(values[TURN]! + spinAngle());
    left = { values, box, at: performance.now(), spinning };
  }

  private readonly tick = (now: number) => {
    const dt = Math.min(0.05, Math.max(0, now - this.last) / 1000);
    this.last = now;
    const steps = Math.max(1, Math.ceil(dt * 240));
    const h = dt / steps;
    let moving = false;
    for (let i = 0; i < COUNT; i++) {
      const [stiffness, damping] = SPRING[i]!;
      const target = this.targets[i]!;
      let value = this.values[i]!;
      let speed = this.speeds[i]!;
      for (let s = 0; s < steps; s++) {
        speed += (stiffness * (target - value) - damping * speed) * h;
        value += speed * h;
      }
      if (Math.abs(target - value) < 0.02 && Math.abs(speed) < 0.2) {
        value = target;
        speed = 0;
      } else moving = true;
      this.values[i] = value;
      this.speeds[i] = speed;
    }
    this.draw();
    if (moving) this.frameId = requestAnimationFrame(this.tick);
  };

  private line(from: number, count: number): string {
    let d = '';
    for (let i = 0; i < count; i++) {
      d += `${i ? 'L' : 'M'}${this.values[from + i * 2]!.toFixed(2)} ${this.values[from + i * 2 + 1]!.toFixed(2)}`;
    }
    return d;
  }

  private draw() {
    const v = this.values;
    const end = EYES_AT - 2;
    const closed = Math.hypot(v[0]! - v[end]!, v[1]! - v[end + 1]!) < 0.4;
    this.paths[0]!.setAttribute('d', this.line(0, RING_POINTS) + (closed ? 'Z' : ''));
    for (let eye = 0; eye < 2; eye++) {
      const from = EYES_AT + eye * EYE_VALUES;
      this.paths[eye + 1]!.setAttribute('d', this.line(from, EYE_POINTS));
      this.paths[eye + 1]!.setAttribute('stroke-width', v[from + EYE_VALUES - 1]!.toFixed(2));
    }
    this.root.setAttribute('transform', `rotate(${(v[TILT]! + v[TURN]!).toFixed(2)} 50 50)`);
  }
}
