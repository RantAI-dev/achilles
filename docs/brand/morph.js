// The Achilles character as three strokes: the ring and two eyes. The face is only the resting pose;
// every other shape is the same three strokes moved there by springs. No cross-fades.
const TAU = Math.PI / 180, RING_N = 96, EYE_N = 17, HALF = 48;
const probe = document.createElementNS('http://www.w3.org/2000/svg', 'path');
function sample(d, n) { probe.setAttribute('d', d); const L = probe.getTotalLength(); return Array.from({ length: n }, (_, i) => { const p = probe.getPointAtLength(L * i / (n - 1)); return [p.x, p.y]; }); }
const arc = (cx, cy, r, a, b) => { const P = t => `${cx + r * Math.cos(t * TAU)} ${cy + r * Math.sin(t * TAU)}`, m = (a + b) / 2; return `M${P(a)}A${r} ${r} 0 0 1 ${P(m)}A${r} ${r} 0 0 1 ${P(b)}`; };
// Closed outlines all start at the lower right, so a point travels the short way to its next place.
function closed(d) { const pts = sample(d, 600).slice(0, -1); let best = 0, m = 9; pts.forEach(([x, y], i) => { const t = Math.abs(Math.atan2(y - 50, x - 50) - 45 * TAU); if (t < m) { m = t; best = i; } });
  const turned = pts.slice(best).concat(pts.slice(0, best)); turned.push(turned[0]);
  return Array.from({ length: RING_N }, (_, i) => turned[Math.round(i * (turned.length - 1) / (RING_N - 1))]); }
const open = d => sample(d, RING_N), eye = (d, w = 9) => ({ p: sample(d, EYE_N), w }), dot = (x, y, w = 14) => ({ p: Array.from({ length: EYE_N }, () => [x, y]), w });
const rect = (x, y, w, h, r) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
const PILL = closed(rect(10, 26, 80, 48, 24)), DISC = closed(rect(18, 18, 64, 64, 32));
const smile = [eye('M33 53Q39.5 43.5 46 53', 4.6), eye('M54 53Q60.5 43.5 67 53', 4.6)];
const SHAPES = {
  face: { ring: PILL, tilt: -10, eyes: [dot(39, 50), dot(61, 50)] },
  happy: { ring: PILL, tilt: -10, eyes: smile },
  sleep: { ring: PILL, tilt: -10, eyes: [eye('M33 51H45', 4.6), eye('M55 51H67', 4.6)] },
  loading: { ring: open(arc(50, 50, 27, 64, 296)), eyes: [eye(arc(50, 50, 27, -30, 0), 10), eye(arc(50, 50, 27, 0, 30), 10)] },
  success: { ring: DISC, eyes: [eye('M36 51L46 61'), eye('M46 61L65 41')] },
  error: { ring: closed('M56.5 21L86 70Q91 80 80 80L20 80Q9 80 14 70L43.5 21Q50 11 56.5 21Z'), eyes: [eye('M50 38V52'), dot(50, 66, 9.5)] },
  search: { ring: open('M83 83L60.7 60.7A25 25 0 1 1 60.8 60.6'), eyes: [dot(35, 43, 9), dot(51, 43, 9)] },
  chat: { ring: closed('M36 17H64A24 24 0 0 1 64 65H47L31 80V64.4A24 24 0 0 1 36 17Z'), eyes: [dot(39, 41, 12), dot(61, 41, 12)] },
  newchat: { ring: closed('M36 17H64A24 24 0 0 1 64 65H47L31 80V64.4A24 24 0 0 1 36 17Z'), eyes: [eye('M50 30V52', 8), eye('M39 41H61', 8)] },
  send: { ring: closed('M82.5 14.5Q87 13 85.5 17.5L61 82Q59 87 56.500 82L45 57.500Q44 56 42.500 55L18 43.500Q13 41 18 39Z'), eyes: [eye('M51 49L58 42', 7), eye('M58 42L66 34', 7)] },
  mail: { ring: closed(rect(12, 24, 76, 52, 13)), eyes: [eye('M30 42L50 56', 8), eye('M50 56L70 42', 8)] },
  calendar: { ring: closed(rect(17, 20, 66, 62, 14)), eyes: [eye('M34 40H66', 8), dot(62, 62, 13)] },
  doc: { ring: closed(rect(23, 13, 54, 74, 13)), eyes: [eye('M39 43H61', 8), eye('M39 59H53', 8)] },
  bell: { ring: closed('M50 14C66 14 74 25 74 42C74 56 84 60 84 66Q84 70 80 70H20Q16 70 16 66C16 60 26 56 26 42C26 25 34 14 50 14Z'), eyes: [eye('M41.500 84Q45 88.500 50 88.500', 8), eye('M50 88.500Q55 88.500 58.500 84', 8)] },
  heart: { ring: closed('M50 83C24 64 14 51 14 37C14 25 23 17 33 17C41 17 47 21 50 28C53 21 59 17 67 17C77 17 86 25 86 37C86 51 76 64 50 83Z'), eyes: [eye('M33 46Q39.5 37 46 46', 4.6), eye('M54 46Q60.5 37 67 46', 4.6)] },
  offline: { ring: closed('M30 75A18 18 0 0 1 27 39.500A25 25 0 0 1 74 37A19.500 19.500 0 0 1 71 75Z'), eyes: [eye('M34 57H45', 4.6), eye('M55 57H66', 4.6)] },
  lock: { ring: closed(rect(22, 47, 56, 38, 13)), eyes: [eye('M36 34V29A14 14 0 0 1 50 15', 8), eye('M50 15A14 14 0 0 1 64 29V34', 8)] },
  call: { ring: closed(rect(10, 27, 54, 46, 15)), eyes: [eye('M77 50L90 37', 8), eye('M77 50L90 63', 8)] },
};
const still = matchMedia('(prefers-reduced-motion: reduce)').matches, live = new Set();
function Achilles(svg, start = 'face') {
  const NS = 'http://www.w3.org/2000/svg', root = svg.appendChild(document.createElementNS(NS, 'g'));
  svg.setAttribute('viewBox', '0 0 100 100');
  const path = [0, 1, 2].map(i => { const p = root.appendChild(document.createElementNS(NS, 'path')); p.setAttribute('class', i ? 'm-eye' : 'm-ring'); return p; });
  const ch = {}, set = (k, v) => { ch[k].t = v; if (still) { ch[k].v = v; ch[k].s = 0; } };
  const add = (k, v, K, C) => ch[k] = { v, s: 0, t: v, K, C };
  const s0 = SHAPES[start];
  // The ring is a little softer halfway round, so it flows into a shape instead of scaling into it.
  s0.ring.forEach(([x, y], j) => { const e = Math.sin(Math.PI * j / (RING_N - 1)), K = 360 - 110 * e, C = 30 - 5 * e; add('rx' + j, x, K, C); add('ry' + j, y, K, C); });
  s0.eyes.forEach((e, i) => { e.p.forEach(([x, y], j) => { add(`e${i}x${j}`, x, 430, 32); add(`e${i}y${j}`, y, 430, 32); }); add('w' + i, e.w, 480, 36); add('lid' + i, 1, 1500, 64); });
  add('tilt', s0.tilt || 0, 260, 24); add('sx', 1, 520, 22); add('sy', 1, 520, 22); add('x', 0, 700, 34); add('y', 0, 380, 22); add('r', 0, 240, 20); add('ex', 0, 260, 26); add('ey', 0, 380, 24);
  let time = 0, q = [], spin = 0, speed = 0, on = false, rest = 0, name = start, loop = null;
  const a = {
    get name() { return name; },
    after(ms, f) { if (!still) q.push([time + ms / 1000, f]); else if (f.pose) f(); },
    cancel() { q = []; loop = null; a.spin(false); for (const [k, v] of [['x', 0], ['y', 0], ['sx', 1], ['sy', 1], ['r', 0], ['ex', 0], ['ey', 0], ['lid0', 1], ['lid1', 1]]) set(k, v); },
    to(n) { name = n; const s = SHAPES[n]; s.ring.forEach(([x, y], j) => { set('rx' + j, x); set('ry' + j, y); }); set('tilt', s.tilt || 0); s.eyes.forEach((e, i) => { e.p.forEach(([x, y], j) => { set(`e${i}x${j}`, x); set(`e${i}y${j}`, y); }); set('w' + i, e.w); }); },
    spin(v) { if (still || v === on) return; on = v; if (!v) rest = Math.ceil((spin + speed * .2) / 360) * 360; },
    set, look(x, y) { set('ex', x); set('ey', y); },
    blink() { set('lid0', .1); set('lid1', .1); a.after(110, () => { set('lid0', 1); set('lid1', 1); }); },
    squash(k = .07) { set('sy', 1 - k); set('sx', 1 + k); a.after(120, () => { set('sy', 1); set('sx', 1); }); },
    hop(h = 12) { set('sy', .86); set('sx', 1.1); a.after(100, () => { set('y', -h); set('sy', 1.1); set('sx', .94); }); a.after(270, () => set('y', 0)); a.after(390, () => { set('sy', .92); set('sx', 1.06); }); a.after(480, () => { set('sy', 1); set('sx', 1); }); },
    shake() { [-7, 7, -5, 4, -2, 0].forEach((v, i) => a.after(i * 65, () => set('x', v))); },
    sway() { [12, -10, 7, -4, 0].forEach((v, i) => a.after(i * 110, () => set('r', v))); },
    repeat(sec, f) { if (still) return; loop = { sec, f, at: time }; f(); },
    play(n) { a.cancel(); (ACT[n] || ((c) => { c.squash(); c.to(n); }))(a); },
    step(dt) { time += dt; if (loop && time - loop.at >= loop.sec) { loop.at += loop.sec; loop.f(); }
      const due = q.filter(x => x[0] <= time); q = q.filter(x => x[0] > time); due.forEach(x => x[1]());
      const n = Math.ceil(dt * 240), h = dt / n;
      for (let i = 0; i < n; i++) { speed += (on ? (430 - speed) * 7 : (rest - spin) * 110 - speed * 20) * h; spin += speed * h; for (const k in ch) { const c = ch[k]; c.s += (c.K * (c.t - c.v) - c.C * c.s) * h; c.v += c.s * h; } } },
    draw() { const v = k => ch[k].v, f = x => x.toFixed(2);
      // Open curves through every sampled point; at this density straight pieces read as smooth.
      const ring = Array.from({ length: RING_N }, (_, j) => f(v('rx' + j)) + ' ' + f(v('ry' + j)));
      const shut = Math.hypot(v('rx0') - v('rx95'), v('ry0') - v('ry95')) < .4;
      path[0].setAttribute('d', 'M' + ring.join('L') + (shut ? 'Z' : ''));
      [0, 1].forEach(i => { const P = Array.from({ length: EYE_N }, (_, j) => [v(`e${i}x${j}`) + v('ex'), v(`e${i}y${j}`) + v('ey')]), lid = v('lid' + i), w = v('w' + i);
        path[i + 1].setAttribute('d', 'M' + P.map(p => f(p[0]) + ' ' + f(p[1])).join('L') + 'l.01 0'); path[i + 1].setAttribute('stroke-width', f(w)); const c = P[8];
        path[i + 1].setAttribute('transform', lid > .99 ? '' : `translate(0 ${f(c[1] * (1 - lid))}) scale(1 ${f(lid)})`); });
      root.setAttribute('transform', `translate(${f(v('x'))} ${f(v('y'))}) rotate(${f(v('tilt') + v('r') + spin % 360)} 50 50) translate(50 78) scale(${v('sx').toFixed(3)} ${v('sy').toFixed(3)}) translate(-50 -78)`); },
  };
  a.draw(); live.add(a); run(); return a;
}
const ACT = {
  face: a => { a.to('face'); a.repeat(5, () => { a.after(1500, () => a.look(3, 0)); a.after(2500, () => a.look(-3, 0)); a.after(3300, () => { a.look(0, 0); a.blink(); }); }); },
  loading: a => { a.squash(.1); a.to('loading'); a.spin(true); },
  success: a => { a.hop(14); a.to('success'); },
  error: a => { a.to('error'); a.squash(.1); a.after(240, () => a.shake()); },
  search: a => { a.to('search'); a.repeat(4.4, () => { a.after(500, () => { a.set('x', -7); a.set('y', -3); a.look(-3, 0); }); a.after(1400, () => { a.set('x', 7); a.look(3, 0); }); a.after(2300, () => { a.set('x', 2); a.set('y', 4); a.look(0, 3); }); a.after(3100, () => { a.set('x', 0); a.set('y', 0); a.look(0, 0); a.blink(); }); }); },
  chat: a => { a.hop(8); a.to('chat'); a.repeat(4, () => { a.after(1500, () => a.blink()); a.after(2400, () => a.squash(.05)); }); },
  send: a => { a.squash(.1); a.to('send'); a.repeat(2.6, () => { a.after(700, () => { a.set('x', 5); a.set('y', -5); }); a.after(1500, () => { a.set('x', 0); a.set('y', 0); }); }); },
  bell: a => { a.to('bell'); a.repeat(3.4, () => a.after(260, () => a.sway())); },
  heart: a => { a.to('heart'); a.repeat(1.5, () => { a.after(200, () => a.squash(-.07)); a.after(460, () => a.squash(-.05)); }); },
  happy: a => { a.to('happy'); a.repeat(3.4, () => a.after(100, () => a.hop(6))); },
  offline: a => { a.to('offline'); a.repeat(4.4, () => { a.set('sy', 1.03); a.after(2200, () => a.set('sy', .97)); }); },
  sleep: a => { a.to('sleep'); a.repeat(4.4, () => { a.set('sy', 1.03); a.after(2200, () => a.set('sy', .97)); }); },
};
let going = false;
function run() { if (going) return; going = true; let last; requestAnimationFrame(function t(now) { const dt = Math.min(.05, (now - (last ?? now)) / 1000); last = now; live.forEach(a => { if (a.off) return; if (dt) a.step(dt); a.draw(); }); requestAnimationFrame(t); }); }
