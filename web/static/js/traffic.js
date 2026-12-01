// The track table and everything derived from it, as the cart keeps it (src/traffic.c, tlist.c, alert.c):
// a new position is shown when the sweep crosses the aircraft's bearing, trails hold the last five shown
// positions, an aircraft missing from two polls is dropped. Pure: no DOM, no GL. Lode: lode/web/web-client.md.
import { AR } from './proto.js';

export const TRAIL_N = 5;
export const MISS_DROP = 2;
export const SWEEP_SECS = 256 / 59.92;      // the cart: 256 frames a turn at NTSC's 59.92 Hz = 4.27 s
export const RANGES = [5, 10, 25, 50, 100];
export const ORDERS = ['NEAREST', 'LOWEST', 'HIGHEST', 'A-Z', 'LOGBOOK'];

export const bearing = (x, y) => (Math.atan2(x, y) / (2 * Math.PI) + 1) % 1;      // turns, clockwise from north
export const distNM = (r) => Math.hypot(r.x, r.y) / 32;

export class Traffic {
  constructor() { this.tracks = new Map(); this.count = 0; }

  clear() { this.tracks.clear(); this.count = 0; }

  // A poll's frame: every aircraft in it gets a `next` position, waiting for the sweep.
  ingest(frame) {
    const seen = new Set();
    for (const r of frame.recs) {
      let t = this.tracks.get(r.icao);
      if (!t) {
        t = { icao: r.icao, cur: null, next: r, hasNext: false, brg: 0, trail: [], hit: -1e9, missed: 0, drop: false, emerg: 0 };
        this.tracks.set(r.icao, t);
      }
      if (!(r.flags & AR.F_EMERG)) t.emerg = 0;
      else if (t.emerg < 2) t.emerg++;                // 2 polls in a row: the alert's debounce; 3 = alerted
      t.next = r;
      t.brg = bearing(r.x, r.y);
      t.hasNext = true;
      t.missed = 0;
      t.drop = false;
      seen.add(r.icao);
    }
    for (const t of this.tracks.values()) {
      if (!seen.has(t.icao) && ++t.missed >= MISS_DROP) t.drop = true;
    }
    this.count = this.live().length;
  }

  // The sweep moved from angle a0 to a1 (turns; a1 may have wrapped past north). Aircraft whose bearing it
  // crossed take their new position; dropped ones go. Returns the tracks that changed.
  sweep(a0, a1, now) {
    const hit = [];
    const crossed = (b) => (a0 <= a1 ? b > a0 && b <= a1 : b > a0 || b <= a1);
    for (const t of this.tracks.values()) {
      if (!crossed(t.brg) && t.cur) continue;         // a new aircraft shows at once, like the cart's first frame
      if (t.drop) { this.tracks.delete(t.icao); hit.push(t); continue; }
      if (!t.hasNext) { if (crossed(t.brg)) t.hit = now; continue; }
      if (t.cur) {
        t.trail.unshift({ x: t.cur.x, y: t.cur.y });
        if (t.trail.length > TRAIL_N) t.trail.length = TRAIL_N;
      }
      t.cur = t.next;
      t.hasNext = false;
      t.hit = now;
      hit.push(t);
    }
    return hit;
  }

  // Show everything now (a zoom, or coming back from the cockpit): no waiting for the sweep.
  flush(now) {
    for (const t of this.tracks.values()) if (t.hasNext || !t.cur) { t.cur = t.next; t.hasNext = false; t.hit = now; }
  }

  live() { return [...this.tracks.values()].filter((t) => !t.drop); }
  get(icao) { const t = this.tracks.get(icao); return t && !t.drop ? t : null; }

  // The traffic list in one of the panel's orders. Emergencies first in every order; ties keep frame order
  // (nearest first). Ground is the lowest altitude; unknown altitude sorts after every known one.
  list(order) {
    const key = (r) => {
      switch (order) {
        case 'LOWEST': return r.flags & AR.F_ALT_UNK ? 1e9 : r.flags & AR.F_GROUND ? -1e9 : r.alt;
        case 'HIGHEST': return r.flags & AR.F_ALT_UNK ? 1e9 : r.flags & AR.F_GROUND ? 1e8 : -r.alt;
        case 'A-Z': return 0;
        default: return Math.hypot(r.x, r.y);       // NEAREST, and LOGBOOK (so selection keeps working)
      }
    };
    return this.live().map((t, i) => ({ t, i, k: key(t.next), e: t.next.flags & AR.F_EMERG ? 0 : 1 }))
      .sort((a, b) => a.e - b.e
        || (order === 'A-Z' ? (a.t.next.cs < b.t.next.cs ? -1 : a.t.next.cs > b.t.next.cs ? 1 : 0) : a.k - b.k)
        || a.i - b.i)
      .map((e) => e.t);
  }
}

// ---------------------------------------------------------------- text, as the cart prints it

export const thousands = (n) => {
  const s = String(Math.abs(Math.trunc(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return n < 0 ? `-${s}` : s;
};
const p3 = (v) => String(Math.min(999, Math.max(0, Math.trunc(v)))).padStart(3, '0');

// A data tag's two lines: "SWA271" / "016 174" (altitude in hundreds of feet, or GND / ---; ground speed).
export function tagLines(r) {
  const alt = r.flags & AR.F_GROUND ? 'GND' : r.flags & AR.F_ALT_UNK ? '---' : p3(Math.max(0, r.alt) >> 2);
  let gs = p3(r.flags & AR.F_GS_UNK ? 0 : r.gs * 2);
  if (gs[0] === '0') gs = ` ${gs.slice(1)}`;
  return [r.cs, `${alt} ${gs}`];
}

// The altitude band a tag is coloured by: emergency, low (< FL100, ground, unknown), mid (< FL180), high.
export function band(r) {
  if (r.flags & AR.F_EMERG) return 'emerg';
  if ((r.flags & (AR.F_GROUND | AR.F_ALT_UNK)) || r.alt < 400) return 'low';
  return r.alt < 720 ? 'mid' : 'high';
}

// The list's distance column, 3 characters: "0.5", "5.6", " 14", "104".
export function listDist(r) {
  const d = distNM(r);
  return d < 9.95 ? d.toFixed(1) : String(Math.round(d)).padStart(3, ' ');
}

const CAT = [
  ['', 'LIGHT', 'SMALL', 'LARGE', 'HIGH VORTEX', 'HEAVY', 'HIGH PERF', 'ROTORCRAFT'],
  ['', 'GLIDER', 'LIGHTER THAN AIR', 'PARACHUTIST', 'ULTRALIGHT', '', 'DRONE', 'SPACE'],
  ['', 'EMERG VEHICLE', 'SERVICE VEHICLE', 'OBSTACLE', 'OBSTACLE', 'OBSTACLE', '', ''],
];
export function category(cat) {
  if (cat === AR.CAT_NONE) return '--';
  const hi = cat >> 4, lo = cat & 0x0F;
  return `${String.fromCharCode(65 + hi)}${lo} ${(lo <= 7 && CAT[hi]?.[lo]) || ''}`.trimEnd();
}
export function squawk(sq) {
  if (sq === AR.SQUAWK_NONE) return '--';
  const name = { 0x7500: 'HIJACK', 0x7600: 'RADIO FAILURE', 0x7700: 'EMERGENCY', 0x1200: 'VFR' }[sq] || '';
  return `${sq.toString(16).toUpperCase().padStart(4, '0')} ${name}`.trimEnd();
}
export const degrees3 = (turn) => p3(Math.round(turn * 360) % 360);
export const trackDeg = (r) => (r.flags & AR.F_TRK_UNK ? '--' : degrees3(r.track / 256));

// The cart's own emergency alert (src/alert.c): a notice composed here, never from the relay.
const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export function emergencyNotice(r) {
  const head = { 0x7700: 'SQUAWK 7700 EMERGENCY', 0x7600: 'SQUAWK 7600 RADIO FAIL', 0x7500: 'SQUAWK 7500 HIJACK' }[r.squawk]
    || 'EMERGENCY';
  const d = distNM(r);
  const pt = POINTS[Math.round(bearing(r.x, r.y) * 8) & 7];
  const l2 = `${r.cs.padEnd(10)}${d < 10 ? d.toFixed(1) : Math.trunc(d)} NM ${pt}`;
  let l3 = r.flags & AR.F_GROUND ? 'ON GROUND' : r.flags & AR.F_ALT_UNK ? 'ALT ?' : `${thousands(r.alt * 25)}FT`;
  if (!(r.flags & AR.F_GS_UNK)) l3 += ` ${r.gs * 2}KT`;
  return { nflags: AR.N_ICAO | AR.N_EMERG, id: 0, icao: r.icao, secs: 20, kind: AR.NK_ALERT, chime: AR.NC_ALERT,
    lines: [head, l2, l3], local: true };
}

// One alert per episode, at most one a minute (GAP_SECS): returns the track to alert about, or null.
export class EmergencyWatch {
  constructor() { this.last = -1e9; }
  check(traffic, now) {
    if (now - this.last < 60) return null;
    for (const t of traffic.live()) {
      if (t.emerg === 2) { t.emerg = 3; this.last = now; return t; }
    }
    return null;
  }
}
