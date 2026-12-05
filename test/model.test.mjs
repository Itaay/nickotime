// node test/model.test.mjs
import assert from 'node:assert/strict';
import * as M from '../model.js';
import * as St from '../streets.js';

const T0 = new Date('2026-11-10T08:00:00').getTime(); // Tuesday
const C = 90, G = 22;
// Simulated taps with +-0.4s noise, missing one green, starting mid-cycle.
const noise = i => ((i * 7919) % 9 - 4) / 10;
function taps(start, cycles, skip = -1) {
  const ev = [];
  for (let k = 0; k < cycles; k++) {
    if (k !== skip) ev.push({ t: start + (k * C + noise(k)) * 1000, e: 'G' });
    ev.push({ t: start + (k * C + G + noise(k + 3)) * 1000, e: 'R' });
  }
  return ev;
}

// cycle estimation tolerates a missed change
assert.equal(M.estimateCycle([90.3, 180.2, 89.6]), 90);

const light = { id: 'a', kind: 'fixed', events: taps(T0, 4, 1) };
const m = M.lightModel(light);
assert.equal(m.C, 90);
assert.ok(Math.abs(m.Gd - 22) < 1, 'green ' + m.Gd);

// state shortly after measuring
let st = M.stateAt(m, T0 + (4 * C + 5) * 1000);
assert.ok(st.known && st.green && st.conf === 'high');
assert.ok(Math.abs(st.left - 17) < 1.5, 'left ' + st.left);
st = M.stateAt(m, T0 + (4 * C + 40) * 1000);
assert.ok(!st.green && Math.abs(st.left - 50) < 1.5);

// crossAt: arriving with 1s of green left waits for the next green
const c = M.crossAt(m, T0 + (5 * C + 21) * 1000, 3);
assert.ok(Math.abs(c.t - (T0 + 6 * C * 1000)) < 1500);

// double taps collapse
assert.equal(M.sessions([{ t: 0, e: 'G' }, { t: 1000, e: 'G' }])[0].events.length, 1);

// daily repeat: clock-synced light (same phase vs midnight every day) with a cycle that doesn't divide a day
const C2 = 110, sync = day => T0 + day * 24 * M.H + 7 * C2 * 1000;
const tapsC = (start, n) => Array.from({ length: n }, (_, k) => [{ t: start + k * C2 * 1000, e: 'G' }, { t: start + (k * C2 + 30) * 1000, e: 'R' }]).flat();
const m2 = M.lightModel({ id: 'a', events: [...tapsC(sync(0), 3), ...tapsC(sync(1), 2), ...tapsC(sync(2), 2)] });
assert.equal(m2.repeat, true);
const week = sync(7) + 33 * C2 * 1000 + 12e3;                 // a week later, 12 s into green
const s2 = M.stateAt(m2, week);
assert.ok(s2.green && Math.abs(s2.left - 18) < 1.5 && s2.conf === 'med', JSON.stringify(s2));
// one lucky match is not enough
const m3 = M.lightModel({ id: 'a', events: [...tapsC(sync(0), 3), ...tapsC(sync(1), 2)] });
assert.equal(m3.repeat, null);
// random daily phase: not "repeats"
const m4 = M.lightModel({ id: 'a', events: [0, 1, 2, 3].flatMap(d => tapsC(sync(d) + d * 37e3, 2)) });
assert.notEqual(m4.repeat, true);
// yesterday at the same clock time outweighs an off-plan visit 2.5 h earlier today
const m5 = M.lightModel({ id: 'a', events: [...tapsC(sync(0), 2), ...tapsC(sync(1) - 2.5 * M.H, 2)] });
const s5 = M.stateAt(m5, sync(1) + 5e3);
assert.ok(s5.green && Math.abs(s5.left - 25) < 2, JSON.stringify(s5));

// ---- aggregated fit: noisy taps, many visits ----
let seed = 7;
const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647 * 2 - 1; // -1..1
// light with true cycle Ct, green Gt, green starting at s0 (+ k*Ct); taps with +-sd s error
const visit = (Ct, Gt, s0, from, cycles, sd) => {
  const k0 = Math.ceil((from - s0) / 1000 / Ct), ev = [];
  for (let k = k0; k < k0 + cycles; k++) {
    ev.push({ t: s0 + (k * Ct + sd * rnd()) * 1000, e: 'G' }, { t: s0 + (k * Ct + Gt + sd * rnd()) * 1000, e: 'R' });
  }
  return ev;
};
// phase error (s) of the forecast at t against the truth
const err = (m, t, Ct, s0) => {
  const st = M.stateAt(m, t), ph = st.green ? st.Gd - st.left : st.C - st.left, tr = (((t - s0) / 1000) % Ct + Ct) % Ct;
  const d = Math.abs(ph - tr) % Ct;
  return Math.min(d, Ct - d);
};
const hr = h => T0 + h * M.H;
// 1. a cycle that isn't a whole second, three short visits: one visit + rounded cycle would be ~30 s off 2 h later
{
  const s0 = hr(0), ev = [...visit(89.6, 25, s0, hr(0), 3, 1), ...visit(89.6, 25, s0, hr(2), 3, 1), ...visit(89.6, 25, s0, hr(4), 3, 1)];
  const m6 = M.lightModel({ id: 'a', events: ev });
  const e6 = err(m6, hr(6), 89.6, s0);
  assert.ok(e6 < 2.5, 'non-integer cycle 2 h later: off by ' + e6);
}
// 2. clock-synced light, one quick visit a day with sloppy taps (+-1.5 s): averaging beats any single visit
{
  const Ct = 100, at = d => T0 + d * 24 * M.H; // synced: green at midnight + k*100 s every day
  const ev = [0, 1, 2, 5, 6].flatMap(d => visit(Ct, 30, at(d), at(d) + (5 + 3 * d) * 60e3, 2, 1.5));
  const m7 = M.lightModel({ id: 'a', events: ev });
  const t7 = at(7) + 10 * 60e3;
  const e7 = err(m7, t7, Ct, at(7)), st7 = M.stateAt(m7, t7);
  assert.ok(e7 < 1, 'five sloppy days: off by ' + e7);
  assert.ok(st7.conf === 'med' && st7.sd < 4, JSON.stringify(st7)); // no visit today: never "sure"
  // 3. today it runs 40 s later (another plan): one live tap overrides the history
  const live = { t: at(7) + 30 * 60e3 + 40e3 + 300e3, e: 'G' }; // a green start in the shifted timing
  const m8 = M.lightModel({ id: 'a', events: [...ev, live] });
  const e8 = err(m8, at(7) + 32 * 60e3, Ct, at(7) + 40e3);
  assert.ok(e8 < 2, 'live tap should win: off by ' + e8);
  // 4. a mis-tap 20 s off doesn't throw the fit
  const bad = [...ev, { t: at(6) + 7 * 60e3 + 20e3, e: 'G' }];
  assert.ok(err(M.lightModel({ id: 'a', events: bad }), t7, Ct, at(7)) < 1.5);
}
// 5. free-running controller: cycle 89.6 s never restarts, so each day starts 25.6 s "later" by the clock
{
  const s0 = T0 - 3 * M.H, at = d => T0 + d * 24 * M.H;
  const ev = [0, 1, 2, 3, 5].flatMap(d => visit(89.6, 25, s0, at(d) + (10 + 10 * rnd()) * 60e3, 2, 1));
  const m9 = M.lightModel({ id: 'a', events: ev }), t9 = at(7) + 20 * 60e3;
  const e9 = err(m9, t9, 89.6, s0);
  assert.ok(e9 < 2, 'free-running, 2 days later: off by ' + e9 + ' ' + JSON.stringify(M.stateAt(m9, t9)));
}
// 6. clock-synced but the controller clock gains 3 s a day
{
  const at = d => T0 + d * 24 * M.H, s0 = d => at(d) + 3e3 * d;
  const ev = [0, 1, 2, 4, 5].flatMap(d => visit(100, 30, s0(d), at(d) + (10 + 10 * rnd()) * 60e3, 2, 1));
  const m10 = M.lightModel({ id: 'a', events: ev });
  const e10 = err(m10, at(8) + 10 * 60e3, 100, s0(8));
  assert.ok(e10 < 2, 'slow clock drift, 3 days later: off by ' + e10);
}
// 7. only single taps, never a pair: cycle and green time still come out
{
  const s0 = T0, ev = [];
  for (const k of [0, 13, 29, 47, 66]) ev.push({ t: s0 + (k * 90 + rnd()) * 1000, e: 'G' });
  for (const k of [5, 22, 51]) ev.push({ t: s0 + (k * 90 + 22 + rnd()) * 1000, e: 'R' });
  const m11 = M.lightModel({ id: 'a', events: ev });
  assert.ok(m11.C === 90 && Math.abs(m11.Gd - 22) < 1.5, `singles: C ${m11.C} Gd ${m11.Gd}`);
  assert.ok(err(m11, s0 + 70 * 90e3 + 10e3, 90, s0) < 2);
}
// gears: around the median of your samples
const gs = M.gears([1.2, 1.4, 1.5, 1.3, 9].map(v => ({ v })), 'walk', 1.39);
assert.ok(Math.abs(gs.find(g => g.k === 'normal').s - 1.4) < 1e-9 && M.gearOf(gs, 1.75) === 'brisk');
assert.equal(M.gears([], 'walk', 1.39)[1].s, 1.39);

// button light: delay from press
const b = M.lightModel({ id: 'b', kind: 'button', events: [{ t: 0, e: 'P' }, { t: 25e3, e: 'G' }, { t: 600e3, e: 'P' }, { t: 635e3, e: 'G' }] });
assert.equal(b.delay, 30);
assert.equal(M.crossAt(b, 2000e3).t, 2030e3);

// simulate + pace: slow down instead of waiting
const models = { a: m };
const tStart = T0 + (4 * C + 30) * 1000;              // red, green again in 60s
const legs = [{ dist: 140, light: 'a' }, { dist: 100, light: null }];
const sim = M.simulate(legs, tStart, 1.4, models);   // arrive after 100s: green (10s into it)
assert.equal(sim.at.length, 1);
const pc = M.pace(70, legs, tStart, models, { normal: 1.4, min: 0.8, max: 2.2, step: 0.05 });
// 70m at 1.4 m/s = 50s -> wait 10s; ease to ~1.15 m/s, arrive as it turns green, same ETA
assert.ok(pc.mood === 'ease' && pc.rec.s < 1.4 && pc.rec.eta <= pc.normal.eta + 2000 && pc.rec.wait0 < 1000, JSON.stringify(pc));
const so = { normal: 1.4, min: 0.8, max: 2.2, step: 0.05 };
// arriving on green at normal pace: keep it (don't push to "arrive sooner")
const tGreen = T0 + (5 * C) * 1000 - 40e3;                // green starts in 40 s, lasts 22 s
assert.equal(M.pace(70, legs, tGreen, models, so).mood, 'keep');
// normal arrives 2 s after green ends; hurrying catches it with 8 s+ left -> hurry, real gain
const tMiss = T0 + (5 * C + G + 2) * 1000 - 50e3;
const ph = M.pace(70, legs, tMiss, models, so);
assert.ok(ph.mood === 'hurry' && ph.gain > 60e3, JSON.stringify(ph));
// a long walk: going faster arrives sooner anyway; that alone is no reason to hurry
const tLong = T0 + (20 * C + 8 - 1500 / 1.4) * 1000; // normal pace gets there 8 s into a green
assert.equal(M.pace(1500, legs, tLong, models, so).mood, 'keep');
// ...but not on a stale forecast
const stale = M.lightModel({ id: 'a', events: taps(T0 - 5 * M.H, 3) });
assert.notEqual(M.pace(70, legs, tMiss, { a: stale }, so).mood, 'hurry');

// route sampling
const rl = M.routeLegs({ from: 'A', via: ['a'], to: 'B' }, { A: { lat: 32, lng: 34.78 }, a: { id: 'a', lat: 32.001, lng: 34.78 }, B: { lat: 32.002, lng: 34.78 } });
const smp = M.samples(rl, 10);
assert.equal(smp[0].leg, 0);
assert.ok(Math.abs(smp[0].d - rl[0].dist) < 1e-6);
assert.equal(smp.at(-1).d, 0);
assert.ok(smp.every((x, i) => i === 0 || x.leg > smp[i - 1].leg || x.d < smp[i - 1].d), 'd decreases within a leg');

// stored path: interior points kept, endpoints follow the places, length is the real path
const by = { A: { id: 'A', lat: 32, lng: 34.78 }, B: { id: 'B', lat: 32, lng: 34.781 } };
const bent = M.routeLegs({ from: 'A', via: [], to: 'B', paths: { 'A>B': { src: 'drawn', pts: [[0, 0], [32.001, 34.7805], [0, 0]] } } }, by)[0];
assert.deepEqual(bent.pts[0], [32, 34.78]);
assert.ok(bent.dist > M.haversine(by.A, by.B) * 2, 'bent path is longer');
const mid = M.along(bent.pts, 0.5);
assert.ok(Math.abs(mid.lat - 32.001) < 1e-6 && Math.abs(mid.lng - 34.7805) < 1e-6);

// street routing: 2x2 grid with the direct edge missing goes around
const g = { n: { 1: [32, 34.78], 2: [32, 34.781], 3: [32.001, 34.78], 4: [32.001, 34.781] }, w: [[1, 3, 4, 2]] };
const sp = St.shortest([g], { lat: 32, lng: 34.78 }, { lat: 32, lng: 34.781 });
assert.equal(sp.length, 4); // a, the two far corners, b
assert.deepEqual(sp[1], [32.001, 34.78]);
assert.equal(St.shortest([g], { lat: 33, lng: 35 }, { lat: 32, lng: 34.781 }), null, 'too far from any street');
// a cut-off lane closer to the target than the network: snap past it to the network
const g2 = { n: { ...g.n, 8: [32.00001, 34.78101], 9: [32.00002, 34.78102] }, w: [...g.w, [8, 9]] };
assert.ok(!St.shortest([g2], { lat: 32, lng: 34.78 }, { lat: 32.00001, lng: 34.78101 }).slice(0, -1).some(p => p[1] > 34.781005), 'not via the cut-off lane');
// pins beside a long street join it at the nearest point, not at a far corner: ~35 m out, 47 m along, 35 m back
const long = { n: { 1: [32, 34.78], 2: [32, 34.79], 3: [32.003, 34.79] }, w: [[1, 2, 3]] };
const side = St.shortest([long], { lat: 32.0003, lng: 34.785 }, { lat: 32.0003, lng: 34.7855 });
assert.ok(side && M.pathLen(side) < 130, JSON.stringify(side));
// a path 3x the straight line (map data missing a crossing) is refused
const gap = { n: { 1: [32, 34.78], 2: [32.01, 34.78], 3: [32.01, 34.7802], 4: [32, 34.7802] }, w: [[1, 2, 3, 4]] };
assert.equal(St.shortest([gap], { lat: 32, lng: 34.78 }, { lat: 32, lng: 34.7802 }), null);
assert.deepEqual(St.compact({ elements: [{ type: 'node', id: 5, lat: 32.1234567, lon: 34.7 }, { type: 'way', nodes: [5] }, { type: 'x' }] }), { n: { 5: [32.123457, 34.7] }, w: [[5]] });
assert.deepEqual(St.cellsFor({ lat: 32.0855, lng: 34.7805 }, { lat: 32.0856, lng: 34.7806 }, 0), ['3208_3478']);

console.log('model tests passed');
