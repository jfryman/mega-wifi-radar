// Cockpit mode's camera and terrain buffer, the cart's logic in floating point (src/cockpit.c, lode/ui/cockpit.md):
// the camera flies on the last fix's velocity and blends each new fix in over 1.5 s; the terrain is a wrapping
// 128 x 128 buffer that strips of new cells stream into as the aircraft moves. Pure: no DOM, no GL.
// Units: x east, y north in cells of the patch's grid; z in the patch's height levels; headings in turns.
import { AR } from './proto.js';

const N = AR.TN, MASK = N - 1;
export const STRIP = 8;                 // cells per streamed strip
export const BLEND_SECS = 1.5;          // a fix's error is taken out over this long
export const SNAP_CELLS = 60;           // a bigger error snaps
export const SNAP_LEVELS = 64;
export const LOST_SECS = 20;            // no good fix this long: SIGNAL LOST
export const TRACK_SECS = 2;            // between /v1/track fetches
export const APPROACH_CELL_M = 60;
export const APPROACH_TOP_M = 800;
const GROUND_AGE = 4;                   // a ground fix older than this never speeds the camera back up
const TAXI_MS = 8;                      // ground speed decays to this between fixes
const BRAKE_BACK_M = 150;               // a ground fix this close behind brakes instead of pulling back
const BANK_RATE = 15;                   // degrees a second
const wrap = (t) => t - Math.round(t);  // a turn difference in -0.5..0.5

export class TerrainBuffer {
  constructor() { this.h = new Uint8Array(N * N); this.c = new Uint8Array(N * N); this.wx = 0; this.wy = 0; this.patch = null; }

  // A whole patch: the buffer holds grid cells [0, 128) x [0, 128).
  load(patch) {
    this.h.set(patch.h); this.c.set(patch.c);
    this.wx = 0; this.wy = 0;
    this.patch = patch;
    this.levelM = patch.levelCm / 100;
    this.version = (this.version || 0) + 1;
  }

  level(x, y) { return this.h[((Math.floor(y) & MASK) << 7) | (Math.floor(x) & MASK)]; }

  // How far the buffer lags being centred on the camera, in cells, per axis (signed).
  lag(cx, cy) { return [cx - (this.wx + N / 2), cy - (this.wy + N / 2)]; }

  // The next strip to fetch, or null: 8 columns (or rows) of the cells ahead once the buffer lags 8+ cells;
  // the bigger lag goes first.
  want(cx, cy) {
    const [lx, ly] = this.lag(cx, cy);
    if (Math.max(Math.abs(lx), Math.abs(ly)) < STRIP) return null;
    if (Math.abs(lx) >= Math.abs(ly)) {
      return lx > 0 ? { x: this.wx + N, y: this.wy, w: STRIP, h: N, dx: STRIP, dy: 0 }
        : { x: this.wx - STRIP, y: this.wy, w: STRIP, h: N, dx: -STRIP, dy: 0 };
    }
    return ly > 0 ? { x: this.wx, y: this.wy + N, w: N, h: STRIP, dx: 0, dy: STRIP }
      : { x: this.wx, y: this.wy - STRIP, w: N, h: STRIP, dx: 0, dy: -STRIP };
  }

  // Spread a fetched strip into the wrapping maps (over the cells furthest behind) and move the window.
  spread(req, strip) {
    if (req.x !== (req.dx > 0 ? this.wx + N : req.dx < 0 ? this.wx - STRIP : this.wx)
      || req.y !== (req.dy > 0 ? this.wy + N : req.dy < 0 ? this.wy - STRIP : this.wy)) return false;   // stale
    for (let j = 0; j < req.h; j++) {
      for (let i = 0; i < req.w; i++) {
        const k = (((req.y + j) & MASK) << 7) | ((req.x + i) & MASK);
        this.h[k] = strip.hgt[j * req.w + i];
        this.c[k] = strip.col[j * req.w + i];
      }
    }
    this.wx += req.dx; this.wy += req.dy;
    this.version++;
    return true;
  }
}

export class Camera {
  constructor() { this.reset(); }

  reset() {
    this.ready = false;
    this.x = this.y = this.z = 0;
    this.vx = this.vy = this.vz = 0;
    this.ex = this.ey = this.ez = 0; this.blend = 0;
    this.heading = 0; this.hTarget = 0; this.hRate = 0;
    this.bank = 0; this.bankTarget = 0;
    this.pitch = 0; this.pitchTarget = 0;
    this.fwdx = 0; this.fwdy = 1;
    this.ground = false; this.brake = false;
    this.lastFix = null; this.lastFixAt = -1e9; this.lastGood = -1e9;
  }

  // Scale, from the patch: metres per cell and per level; the eye never goes below a third of a cell above ground.
  setScale(cellM, levelM) { this.cellM = cellM; this.levelM = levelM; this.eye = cellM / 3 / levelM; }

  // A track fix (decoded ar_track), at time now (seconds).
  fix(k, now) {
    if (!(k.kflags & AR.K_FOUND)) return;
    this.ground = !!(k.kflags & AR.K_GROUND);
    let age = k.age;
    if (this.ground && age > GROUND_AGE) age = GROUND_AGE + Math.min(8, (age - GROUND_AGE) / 3);
    const tx = k.x + k.vx * age, ty = k.y + k.vy * age, tz = k.z + k.vz * (this.ground ? 0 : age);

    // the heading the fixes turn at, so the view keeps turning between them
    if (this.lastFix && now > this.lastFixAt) {
      const r = wrap(k.heading - this.lastFix.heading) / (now - this.lastFixAt);
      this.hRate = Math.max(-0.02, Math.min(0.02, r));
    }
    this.hTarget = k.heading;
    this.bankTarget = Math.max(-45, Math.min(45, k.bank));
    this.pitchTarget = k.gs > 30 ? Math.max(-0.19, Math.min(0.19, Math.atan2(k.vrate, k.gs * 101.27))) : 0;

    const stale = this.ground && k.age > GROUND_AGE;
    const ex = tx - this.x, ey = ty - this.y, ez = tz - this.z;
    this.brake = false;
    if (!this.ready || Math.hypot(ex, ey) > SNAP_CELLS || Math.abs(ez) > SNAP_LEVELS) {
      this.x = tx; this.y = ty; this.z = tz;
      this.vx = k.vx; this.vy = k.vy; this.vz = k.vz;
      this.heading = k.heading; this.bank = this.bankTarget; this.pitch = this.pitchTarget;
      this.blend = 0;
      this.ready = true;
    } else if (this.ground && ex * this.fwdx + ey * this.fwdy < 0 && Math.hypot(ex, ey) * this.cellM < BRAKE_BACK_M) {
      this.brake = true;                // nothing on the ground goes backwards: stop, don't glide back
      this.blend = 0;
      this.vz = 0;
    } else {
      if (!stale) { this.vx = k.vx; this.vy = k.vy; }
      this.vz = k.vz;
      this.ex = ex / BLEND_SECS; this.ey = ey / BLEND_SECS; this.ez = ez / BLEND_SECS;
      this.blend = BLEND_SECS;
    }
    this.lastFix = k; this.lastFixAt = now; this.lastGood = now;
  }

  lost(now) { return now - this.lastGood > LOST_SECS; }

  // Advance dt seconds. groundLevel(x, y): the terrain level under a point.
  step(dt, groundLevel) {
    if (!this.ready) return;
    if (this.ground) {
      const sp = Math.hypot(this.vx, this.vy) * this.cellM;
      const k = this.brake ? Math.exp(-dt / 0.53) : sp > TAXI_MS ? Math.exp(-dt / 8.5) : 1;
      this.vx *= k; this.vy *= k;
    }
    let dx = this.vx * dt, dy = this.vy * dt, dz = this.vz * dt;
    if (this.blend > 0) {
      const b = Math.min(dt, this.blend);
      dx += this.ex * b; dy += this.ey * b; dz += this.ez * b;
      this.blend -= b;
    }
    this.x += dx; this.y += dy; this.z += dz;
    const sp = Math.hypot(this.vx, this.vy);
    if (sp > 1e-4) { this.fwdx = this.vx / sp; this.fwdy = this.vy / sp; }

    this.hTarget += this.hRate * dt;
    this.heading += wrap(this.hTarget - this.heading) * (1 - Math.exp(-dt * 7.5));
    this.heading -= Math.floor(this.heading);
    const db = this.bankTarget - this.bank, mb = BANK_RATE * dt;
    this.bank += Math.max(-mb, Math.min(mb, db));
    this.pitch += (this.pitchTarget - this.pitch) * (1 - Math.exp(-dt * 2));

    const floor = groundLevel(this.x, this.y) + this.eye;
    if (this.z < floor) this.z = floor;
  }

  // Height above the ground under the camera, metres.
  agl(groundLevel) { return (this.z - groundLevel(this.x, this.y)) * this.levelM; }

  // Does this height still suit the patch's scale? The relay picks cell = height / 5 (100..3000 m), and one
  // approach scale (60 m) below 500 m; a patch is replaced when the height has halved or doubled against it.
  needsNewPatch(aglM) {
    if (this.cellM <= APPROACH_CELL_M) return aglM > APPROACH_TOP_M;
    const suits = this.cellM * 5;
    if (aglM < suits / 2) return this.cellM > 100 || aglM < 250;
    return aglM > suits * 2 && this.cellM < 3000;
  }
}

// The patch's centre, from its key ("lat,lon,cell,level,base,hi"), and a point's offset from home in nm
// (flat earth, as the cart's HUD does it): for FROM / BRG / DIST.
export function fromHome(key, cellM, x, y, home) {
  const [lat, lon] = key.split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const north = (lat - home.lat) * 111320 + (y - N / 2) * cellM;
  const east = (lon - home.lon) * 111320 * Math.cos(home.lat * Math.PI / 180) + (x - N / 2) * cellM;
  return { nm: Math.hypot(north, east) / 1852, brg: (Math.atan2(east, north) / (2 * Math.PI) + 1) % 1 };
}
