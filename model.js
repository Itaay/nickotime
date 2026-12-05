// Pure timing logic: fits light cycles from user taps, predicts state, simulates routes.
// Events: {t: epoch ms, e: 'G' (ped green started) | 'R' (red started) | 'P' (button pressed)}

const SESSION_GAP = 5 * 60e3;   // taps further apart than this belong to different visits
const DOUBLE_TAP = 3e3;         // same-kind taps closer than this are one tap
export const DETOUR = 1.25;     // straight line -> street distance, only for legs without a street or drawn path
export const H = 3600e3;

export const median = a => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mod = (a, n) => ((a % n) + n) % n;

export function haversine(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function sessions(events) {
  const out = [];
  let cur = null;
  for (const ev of [...events].sort((a, b) => a.t - b.t)) {
    if (!cur || ev.t - cur.end > SESSION_GAP) out.push(cur = { events: [], start: ev.t, end: ev.t });
    const last = cur.events.findLast(x => x.e === ev.e);
    if (!last || ev.t - last.t > DOUBLE_TAP) cur.events.push(ev);
    cur.end = ev.t;
  }
  return out;
}

function cycleDiffs(s) {
  const d = [];
  for (const k of ['G', 'R']) {
    const ts = s.events.filter(e => e.e === k).map(e => e.t);
    for (let i = 1; i < ts.length; i++) d.push((ts[i] - ts[i - 1]) / 1000);
  }
  return d.filter(x => x >= 15 && x <= 400);
}

// Diffs may span several cycles when a change was missed; divide by the multiple of the shortest.
export function estimateCycle(diffs, raw = false) {
  if (!diffs.length) return null;
  const base = Math.min(...diffs), c = median(diffs.map(d => d / Math.max(1, Math.round(d / base))));
  return raw ? c : Math.round(c); // controllers usually run whole-second cycles
}

function greenDurations(s, C) {
  const out = [], ev = s.events.filter(e => e.e !== 'P');
  for (let i = 1; i < ev.length; i++) {
    const a = ev[i - 1], b = ev[i], dt = (b.t - a.t) / 1000;
    if (C && dt >= C) continue;
    if (a.e === 'G' && b.e === 'R') out.push(dt);
    else if (C && a.e === 'R' && b.e === 'G') out.push(C - dt);
  }
  return out;
}

// Gaps between same-kind taps on the same day are whole numbers of cycles: find the cycle that explains
// them best (a longer cycle matching is less likely to be chance; its multiples match only half the gaps).
function cycleFromSingles(ss) {
  const d = [];
  for (const k of ['G', 'R']) {
    const ts = ss.flatMap(s => s.events).filter(e => e.e === k).map(e => e.t).sort((a, b) => a - b);
    for (let i = 0; i < ts.length; i++) for (let j = i + 1; j < ts.length && ts[j] - ts[i] < 4 * H; j++) if (ts[j] - ts[i] > 30e3) d.push((ts[j] - ts[i]) / 1000);
  }
  if (d.length < 3) return null;
  let best = null, bs = -Infinity;
  for (let c = 30; c <= 200; c++) {
    const k = d.filter(x => { const r = x % c; return Math.min(r, c - r) <= 2; }).length;
    const sc = k * Math.log(c / 4) - (d.length - k) * 3;
    if (k >= 3 && k / d.length >= 0.75 && sc > bs) { bs = sc; best = c; }
  }
  return best;
}
// Red taps sit "green time" after green taps, modulo the cycle, even from different visits that day.
function greenFromSingles(ss, C) {
  const ev = ss.flatMap(s => s.events), out = [];
  for (const r of ev) if (r.e === 'R') for (const g of ev) if (g.e === 'G' && Math.abs(r.t - g.t) < 4 * H) out.push(mod((r.t - g.t) / 1000, C));
  const v = median(out);
  return v != null && v > 3 && v < C - 3 ? v : null;
}

export function lightModel(light) {
  const ss = sessions(light.events || []);
  let C = estimateCycle(ss.flatMap(cycleDiffs)), C0 = estimateCycle(ss.flatMap(cycleDiffs), true);
  if (!C) C = C0 = cycleFromSingles(ss); // nobody had time for two taps in a row: use gaps between single taps
  let Gd = median(ss.flatMap(s => greenDurations(s, estimateCycle(cycleDiffs(s)) || C)));
  if (Gd == null && C) Gd = greenFromSingles(ss, C);
  const sess = ss.map(s => {
    const sc = estimateCycle(cycleDiffs(s)) || C;
    const sg = median(greenDurations(s, sc)) ?? Gd;
    const lastG = s.events.findLast(e => e.e === 'G'), lastR = s.events.findLast(e => e.e === 'R');
    let anchor = null; // a time when green started
    if (lastG && (!lastR || lastG.t > lastR.t || sg == null)) anchor = lastG.t;
    else if (lastR && sg != null) anchor = lastR.t - sg * 1000;
    return { start: s.start, end: s.end, n: s.events.length, C: sc, Gd: sg, anchor };
  });
  // Button lights: delay from press to green.
  const delays = [];
  const all = ss.flatMap(s => s.events);
  all.forEach((e, i) => {
    if (e.e !== 'P') return;
    const g = all.slice(i + 1).find(x => x.e === 'G');
    if (g && g.t - e.t < 180e3) delays.push((g.t - e.t) / 1000);
  });
  // Does the phase repeat across days at the same clock time (controller clock-synced)?
  // Compared by phase relative to local midnight (a day is rarely a whole number of cycles), and only
  // between visits at a similar clock time (each time-of-day plan has its own offset).
  const errs = [];
  const usable = sess.filter(s => s.anchor != null && s.C);
  for (let i = 0; i < usable.length; i++) for (let j = i + 1; j < usable.length; j++) {
    const a = usable[i], b = usable[j];
    if (b.anchor - a.anchor < 12 * H || Math.abs(a.C - b.C) > 0.5 || todDist(a.anchor, b.anchor) > 60) continue;
    const x = mod(todS(b.anchor) - todS(a.anchor), a.C);
    errs.push(Math.min(x, a.C - x));
  }
  // a single match is often luck (8 s window out of a 60-120 s cycle): need 2+ pairs, mostly matching
  const good = errs.filter(e => e <= 4).length;
  const repeat = errs.length >= 2 && good / errs.length >= 2 / 3 ? true
    : errs.length && good === 0 && errs.every(e => e > 8) ? false : null;
  // Every tap becomes one observation of "green started at": G taps directly, R taps minus that visit's green time.
  const obs = [];
  ss.forEach((s, si) => {
    const sg = sess[si].Gd ?? Gd;
    for (const e of s.events) {
      if (e.e === 'G') obs.push({ t: e.t, w: 1, si });
      else if (e.e === 'R' && sg != null) obs.push({ t: e.t - sg * 1000, w: 0.6, si }); // green time is itself estimated
    }
  });
  return {
    kind: light.kind || 'fixed', C, C0, Gd, sessions: sess, repeat, obs,
    delay: median(delays), delayMax: delays.length ? Math.max(...delays) : null, nDelays: delays.length,
    lastPress: all.findLast(e => e.e === 'P')?.t ?? null,
  };
}

const dayClass = t => { const d = new Date(t).getDay(); return d === 5 ? 1 : d === 6 ? 2 : 0; }; // Sun-Thu / Fri / Sat
const tod = t => { const d = new Date(t); return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60; };
const todDist = (a, b) => { const x = Math.abs(tod(a) - tod(b)); return Math.min(x, 1440 - x); };
const todS = t => { const d = new Date(t); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() + d.getMilliseconds() / 1000; };

// One cycle length and phase fitted to ALL observations, weighted for the time asked about: same clock time
// (each time-of-day plan has its own timing), same kind of day, recent, and above all taps from the last
// half hour. Coordinates are seconds of the local day, so visits on different days overlay (clock-synced
// controllers repeat daily). Tap errors average out instead of adding up cycle after cycle.
const LIVE = 30 * 60e3, TAP_SD = 0.7; // typical tap error, s
const sumOf = a => a.reduce((x, y) => x + y, 0);

function solve(pts, C0, fixC = null) {
  const xs = pts.map(p => p.x), S = Math.max(...xs) - Math.min(...xs);
  let C = fixC ?? C0;
  // with taps many cycles apart, a 0.1 s error in the cycle is seconds by the end: search it first
  if (fixC == null && S > 10 * C0) {
    let best = -1;
    const step = Math.min(0.05, C0 * C0 / (8 * S));
    for (let c = C0 - 1; c <= C0 + 1; c += step) {
      let re = 0, im = 0;
      for (const p of pts) { const ang = 2 * Math.PI * p.x / c; re += p.w * Math.cos(ang); im += p.w * Math.sin(ang); }
      if (re * re + im * im > best) { best = re * re + im * im; C = c; }
    }
  }
  let re = 0, im = 0;
  for (const p of pts) { const ang = 2 * Math.PI * p.x / C; re += p.w * Math.cos(ang); im += p.w * Math.sin(ang); }
  let a = Math.atan2(im, re) / (2 * Math.PI) * C; // a green start, in the same coordinates
  // least squares on (cycle number, time); mis-taps (>4 s off) lose weight
  let ws = pts.map(p => p.w), n, W, nb, Snn, rms;
  const lsq = (cFixed) => {
    n = pts.map(p => Math.round((p.x - a) / C));
    W = sumOf(ws); nb = sumOf(n.map((k, i) => ws[i] * k)) / W;
    const xb = sumOf(pts.map((p, i) => ws[i] * p.x)) / W;
    Snn = sumOf(n.map((k, i) => ws[i] * (k - nb) ** 2));
    if (!cFixed && Snn > 0.5 * W && S > 2 * C) C = sumOf(n.map((k, i) => ws[i] * (k - nb) * (pts[i].x - xb))) / Snn;
    if (Math.abs(C - C0) > 1.5) C = C0; // gaps between taps in one visit pin the cycle to about a second
    a = xb - nb * C;
    const r = pts.map((p, i) => p.x - a - n[i] * C);
    rms = Math.sqrt(sumOf(r.map((x, i) => ws[i] * x * x)) / W);
    return r;
  };
  for (let it = 0; it < 3; it++) { const r = lsq(fixC != null); ws = pts.map((p, i) => Math.abs(r[i]) > 4 ? p.w * 16 / r[i] ** 2 : p.w); }
  lsq(fixC != null);
  let sdC = fixC != null ? 0 : S > 2 * C ? null : 0.3;
  // whole-second cycle if the data agrees: then the cycle is exact and only the phase is uncertain
  if (fixC == null && Math.abs(C - Math.round(C)) > 1e-9) {
    const keep = { C, a, rms, n, nb, Snn, W };
    C = Math.round(C);
    lsq(true);
    if (rms <= keep.rms + 0.3) sdC = 0.01;
    else ({ C, a, rms, n, nb, Snn, W } = keep);
  } else if (fixC == null) sdC = 0.01;
  const Neff = W * W / sumOf(ws.map(w => w * w)), sr = Math.max(rms, TAP_SD);
  if (sdC == null) sdC = sr / Math.sqrt(Math.max(Snn, 1e-9) * Neff / W);
  return { C, a, nb, sr, sdA: sr / Math.sqrt(Neff), sdC, ws };
}

function fitAt(m, t) {
  const xq = todS(t), dc = dayClass(t);
  let pts = [];
  for (const o of m.obs) {
    const dt = Math.abs(t - o.t), sameDay = dt < 12 * H; // shortcut: "same day" = within 12 h
    let w = o.w * 0.5 ** (dt / (21 * 24 * H)) * Math.exp(-0.5 * (todDist(t, o.t) / 90) ** 2);
    if (!sameDay && dayClass(o.t) !== dc) w *= 0.2;
    if (dt < LIVE) w *= 6;
    if (w < 1e-4) continue;
    let x = todS(o.t) - xq;
    x -= 86400 * Math.round(x / 86400); // relative to the time asked about, across midnight
    pts.push({ x, w, live: dt < LIVE, sameDay, si: o.si, td: todDist(t, o.t), d: Math.round(((o.t - t) / 1000 - x) / 86400) });
  }
  if (!pts.length) return null;
  const C0 = m.C0 || m.C;
  // A steady shift per day: a free-running controller (a day isn't a whole number of its cycles) or a
  // drifting clock moves the phase by the same amount each day. Needs taps on 3+ days.
  const D = pts.filter(p => !p.live); // past taps only: today's live taps have their own say below
  const days = [...new Set(D.map(p => p.d))];
  let drift = 0, ambiguous = false;
  const hk = Math.floor(t / H), dc0 = m._drift ||= new Map();
  if (days.length >= 3 && dc0.has(hk)) ({ drift, ambiguous } = dc0.get(hk));
  else if (days.length >= 3) { // big shifts wrap around the cycle: find them by how well the days line up
    const wmax = Math.max(...D.map(p => p.w)), Q = D.filter(p => p.w > wmax * 1e-3), W = sumOf(Q.map(p => p.w));
    const coh = b => {
      let re = 0, im = 0;
      for (const p of Q) { const ang = 2 * Math.PI * (p.x - b * p.d) / C0; re += p.w * Math.cos(ang); im += p.w * Math.sin(ang); }
      return Math.hypot(re, im) / W;
    };
    const r0 = coh(0), grid = [];
    for (let b = -C0 / 2; b < C0 / 2; b += 0.5) grid.push([b, coh(b)]);
    let rb = r0;
    for (const [b, r] of grid) if (r > rb) { rb = r; drift = b; }
    for (let b = drift - 0.5, e = drift + 0.5; b <= e; b += 0.05) { const r = coh(b); if (r > rb) { rb = r; drift = b; } }
    if (!(rb > 0.8 && rb > r0 + 0.1)) drift = 0;
    // evenly spaced days (e.g. every 5th) fit several shifts equally: then say so instead of guessing
    else ambiguous = grid.some(([b, r], i) => { // another separate peak nearly as good (not the shoulder of this one)
      const prev = grid[(i + grid.length - 1) % grid.length][1], next = grid[(i + 1) % grid.length][1];
      return r >= prev && r >= next && Math.abs(mod(b - drift + C0 / 2, C0) - C0 / 2) > 2 && r > rb - 0.05;
    });
    dc0.set(hk, { drift, ambiguous });
  }
  if (drift) {
    for (const p of D) p.x -= drift * p.d;
  }
  let f = D.length ? solve(D, C0) : null;
  if (days.length >= 3) { // then refine shift and cycle together (x = a + n*C + shift*day); small shifts show up here
    const big = drift !== 0, base = D.map(p => p.x), f0 = f;
    // When visits creep through the day, "cycle slightly off" and "daily shift" look alike: keep the cycle
    // near what single visits measured, and prefer a whole-second one when it fits about as well.
    const refine = Cint => {
      D.forEach((p, i) => { p.x = base[i]; });
      let g = Cint ? solve(D, C0, Cint) : f0, tot = 0, sdB = Infinity;
      const sdC = Cint ? 0.01 : f0.sdC;
      for (let it = 0; it < 4; it++) {
        const ws = g.ws, W = sumOf(ws), Neff = W * W / sumOf(ws.map(w => w * w));
        const n = D.map(p => Math.round((p.x - g.a) / g.C)), r = D.map((p, i) => p.x - g.a - n[i] * g.C);
        const nb = sumOf(n.map((k, i) => ws[i] * k)) / W, db = sumOf(D.map((p, i) => ws[i] * p.d)) / W;
        let Snn = 0, Sdd = 0, Snd = 0, Snr = 0, Sdr = 0;
        D.forEach((p, i) => { const N = n[i] - nb, D = p.d - db; Snn += ws[i] * N * N; Sdd += ws[i] * D * D; Snd += ws[i] * N * D; Snr += ws[i] * N * r[i]; Sdr += ws[i] * D * r[i]; });
        if (Sdd < 1e-9) break;
        const det = Snn * Sdd - Snd * Snd;
        let dC = !Cint && det > 1e-9 * Snn * Sdd ? (Snr * Sdd - Sdr * Snd) / det : 0;
        if (Math.abs(g.C + dC - C0) > 0.75) dC = 0;
        const dB = dC ? (Sdr * Snn - Snr * Snd) / det : Sdr / Sdd;
        sdB = g.sr / Math.sqrt((dC ? det / Snn : Sdd) * Neff / W);
        tot += dB;
        for (const p of D) p.x -= dB * p.d;
        g = solve(D, C0, g.C + dC);
        g.sdC = sdC;
      }
      return { g, tot, sdB, xs: D.map(p => p.x) };
    };
    const A = refine(null), B = refine(Math.round(A.g.C)), R = B.g.sr <= A.g.sr + 0.3 ? B : A;
    // a small shift has to earn its place: clearly significant AND clearly better than no shift at all
    if (big || (Math.abs(R.tot) > 3 * R.sdB && Math.abs(R.tot) > 0.3 && f0.sr > 1.5 && R.g.sr < 0.8 * f0.sr)) { drift += R.tot; D.forEach((p, i) => { p.x = R.xs[i]; }); f = R.g; }
    else { D.forEach((p, i) => { p.x = base[i]; }); f = f0; } // no real shift: keep the plain fit
  }
  // repeats daily: confirmed by visit pairs, or 3+ days that line up within tap noise without any shift
  const daily = m.repeat === true || (!drift && days.length >= 3 && f && f.sr <= 1.5);
  f = drift ? Object.assign(solve(pts, C0, f.C), { sdC: f.sdC }) : solve(pts, C0); // now with today's taps too
  if (!drift && m.repeat === false) { // no pattern across days: only today's taps say anything
    pts = pts.filter(p => p.sameDay);
    if (!pts.length) return null;
    f = solve(pts, C0);
  }
  let used = pts;
  const live = pts.filter(p => p.live), hist = pts.filter(p => !p.live);
  if (live.length && hist.length) {
    // taps from right now that disagree with history win (today's plan can differ); checked against history alone
    const h = solve(hist, C0);
    const off = sumOf(live.map(p => p.w * Math.abs(mod(p.x - h.a + h.C / 2, h.C) - h.C / 2))) / sumOf(live.map(p => p.w));
    if (off > 2.5) { f = solve(live, h.C, h.C); f.sdC = h.sdC; used = live; }
  }
  const k = Math.round(-f.a / f.C), wsum = sumOf(f.ws);
  let sd = Math.sqrt(f.sdA ** 2 + ((k - f.nb) * f.sdC) ** 2);
  const today = pts.some(p => p.sameDay), near = Math.min(...pts.map(p => p.td)); // minutes to the closest tap's clock time
  if (drift) { // the shift itself is estimated: its error grows with days away from the taps
    const dd = days.map(Number), db = sumOf(dd) / dd.length, sdB = f.sr / Math.sqrt(Math.max(1, sumOf(dd.map(d => (d - db) ** 2))));
    sd = Math.hypot(sd, db * sdB);
  }
  if (!today) {
    // days since the closest tap: a shift nobody has measured yet may have built up since then
    const away = Math.min(...pts.map(p => Math.abs(p.d)));
    sd = Math.hypot(sd, drift ? 1 : daily ? 0.7 : 2, drift ? 0 : away * (daily ? 0.3 : 1));
  }
  if (ambiguous) sd = Math.max(sd, f.C / 4);
  let conf = sd <= 1.5 ? 'high' : sd <= 4 ? 'med' : 'low';
  if (conf === 'high' && !pts.some(p => p.sameDay && p.td <= 45)) conf = 'med'; // "sure" needs a visit today, near this time
  if (near > 120) conf = 'low'; // other timing plans may run at other times of day
  // nothing from today, and neither a daily repeat nor a daily shift is established: other days can't vouch
  if (!today && !drift && !daily) conf = 'low';
  // green time: from the visits that count most now
  const bySess = new Map();
  used.forEach((p, i) => bySess.set(p.si, (bySess.get(p.si) || 0) + f.ws[i]));
  let gw = 0, gs = 0;
  for (const [si, w] of bySess) { const g = m.sessions[si].Gd; if (g != null) { gw += w; gs += w * g; } }
  return { tb: t, C: f.C, a: f.a, Gd: gw ? gs / gw : m.Gd, sd, conf, n: wsum, drift, daily, age: Math.min(...m.obs.map(o => Math.abs(t - o.t))) };
}

const fits = new WeakMap(); // per model: fits by 2-minute bucket (weights barely move within one)
export function fit(m, t) {
  if (!m?.C || !m.obs?.length) return null;
  let c = fits.get(m);
  if (!c) fits.set(m, c = new Map());
  const key = Math.floor(t / 120e3);
  if (!c.has(key)) c.set(key, fitAt(m, key * 120e3 + 60e3));
  return c.get(key);
}

// {known, green, left: s until change, total: s of current phase, conf, sd: +-s}
export function stateAt(m, t) {
  const f = fit(m, t);
  if (!f || f.Gd == null) return { known: false };
  const ph = mod((t - f.tb) / 1000 - f.a, f.C);
  const green = ph < f.Gd;
  return { known: true, green, left: green ? f.Gd - ph : f.C - ph, total: green ? f.Gd : f.C - f.Gd, conf: f.conf, sd: f.sd, C: f.C, Gd: f.Gd, age: f.age, drift: f.drift, daily: f.daily };
}

// Earliest time >= t at which one can start crossing with at least minLeft s of green.
export function crossAt(m, t, minLeft = 3) {
  if (!m) return { t, known: false };
  const st = stateAt(m, t);
  if (st.known) {
    if (st.green && st.left >= minLeft) return { t, known: true, conf: st.conf };
    return { t: t + (st.green ? st.left + st.C - st.Gd : st.left) * 1000, known: true, conf: st.conf };
  }
  if (m.kind === 'button') {
    const d = (m.delay ?? 30) * 1000;
    if (m.lastPress && m.lastPress <= t && t < m.lastPress + d) return { t: m.lastPress + d, known: true, conf: 'low' };
    return { t: t + d, known: m.delay != null, conf: 'low' };
  }
  return { t, known: false };
}

// legs: [{dist (m), light?: id}] — walk dist, then cross light (if any).
export function simulate(legs, t0, speed, models, minLeft = 3) {
  let t = t0, wait = 0, unknown = 0;
  const at = [];
  for (const leg of legs) {
    t += leg.dist / speed * 1000;
    if (leg.light) {
      const c = crossAt(models[leg.light], t, minLeft);
      if (!c.known) unknown++;
      at.push({ light: leg.light, arrive: t, cross: c.t, known: c.known });
      wait += c.t - t;
      t = c.t;
    }
  }
  return { eta: t, wait, at, unknown };
}

// What to do on the way to the next light (distance d), the rest at normal speed:
// 'keep' your pace; 'ease' off to arrive as it turns green instead of waiting there; or 'hurry', but only
// when that catches an earlier green (>10 s real gain) with green to spare and the forecast is fresh.
export function pace(d, rest, t, models, { normal, min, max, step, ups, minLeft = 3, margin = 8 }) {
  const m = models[rest[0].light];
  const run = (s, need = minLeft) => {
    const arrive = t + d / s * 1000, c = crossAt(m, arrive, need);
    return { s, cross: c.t, wait0: c.t - arrive, conf: c.conf, eta: simulate(rest.slice(1), c.t, normal, models, minLeft).eta };
  };
  const norm = run(normal);
  let rec = norm, mood = 'keep';
  if (!ups) { ups = []; for (let s = normal + step; s <= max + 1e-9; s += step) ups.push([s, 10e3]); }
  let gain = 0;
  if (norm.conf === 'high') for (const [s, worth, maxD = Infinity] of ups) { // [speed, waiting it must save, only within m]
    if (d > maxD) continue;
    const o = run(s, Math.max(minLeft, margin));
    // count only waiting avoided: arriving sooner just because you went faster is no reason to rush
    const saved = norm.eta - o.eta - (d / normal - d / s) * 1000;
    if (o.wait0 < 1000 && saved > worth) { rec = o; mood = 'hurry'; gain = saved; break; }
  }
  if (mood === 'keep' && norm.wait0 > 1500 && d > 0) {
    const s = d / ((norm.cross + 1000 - t) / 1000);
    if (s >= min) { rec = run(s); mood = 'ease'; }
  }
  return { rec, normal: norm, mood, gain };
}

export function routeLegs(route, byId) {
  const pts = [byId[route.from], ...route.via.map(id => byId[id]), byId[route.to]];
  if (pts.some(p => !p || p.lat == null)) return null;
  return pts.slice(1).map((p, i) => {
    const a = pts[i], key = `${a.id}>${p.id}`, path = route.paths?.[key]?.pts; // src 'none' (no street found) has no pts
    // stored interior points, current endpoints (a light may have been moved since)
    const line = [[a.lat, a.lng], ...(path ? path.slice(1, -1) : []), [p.lat, p.lng]];
    return { key, dist: path ? pathLen(line) : haversine(a, p) * DETOUR, light: i < route.via.length ? p.id : null, from: a, to: p, pts: line, src: route.paths?.[key]?.src || null };
  });
}

const hv = (a, b) => haversine({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });
export const pathLen = pts => pts.slice(1).reduce((s, p, i) => s + hv(pts[i], p), 0);

// Point a fraction f (0..1) of the way along a [[lat, lng], ...] line.
export function along(pts, f) {
  let left = Math.max(0, Math.min(1, f)) * pathLen(pts);
  for (let i = 1; i < pts.length; i++) {
    const seg = hv(pts[i - 1], pts[i]);
    if (left <= seg || i === pts.length - 1) {
      const k = seg ? Math.min(1, left / seg) : 0;
      return { lat: pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, lng: pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k };
    }
    left -= seg;
  }
  return { lat: pts[0][0], lng: pts[0][1] };
}

// Points every ~step m along the route's path; d = street distance left to the end of that leg.
export function samples(legs, step = 8) {
  const out = [];
  legs.forEach((L, i) => {
    const n = Math.max(1, Math.round(L.dist / step));
    for (let k = 0; k < n; k++) {
      const f = k / n;
      out.push({ ...along(L.pts, f), leg: i, d: L.dist * (1 - f) });
    }
  });
  const last = legs.at(-1);
  out.push({ lat: last.to.lat, lng: last.to.lng, leg: legs.length - 1, d: 0 });
  return out;
}

// Your own speeds: samples (m/s) from GPS or from timed stretches; gears are set around their median.
const GEARS = { walk: [['chill', 0.8], ['normal', 1], ['brisk', 1.2], ['run', 1.9]], bike: [['chill', 0.75], ['normal', 1], ['brisk', 1.25], ['run', 1.5]] };
export function gears(samples, mode, fallback) {
  const v = (samples || []).slice(-30).map(x => x.v);
  const normal = v.length >= 3 ? median(v) : fallback;
  return GEARS[mode].map(([k, f]) => ({ k, s: normal * f }));
}
export const gearOf = (gs, s) => gs.reduce((a, b) => Math.abs(b.s - s) < Math.abs(a.s - s) ? b : a).k;
