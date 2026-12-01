// The quality governor: the same page must run on a desktop GPU and on the office kiosk (a Raspberry Pi 4 on a
// 1080p TV), so the renderers take a level and this drops it when the frame rate says the machine can't keep up.
// It only ever steps down by itself: stepping back up would oscillate (vsync hides headroom). Pure.
// Lode: lode/web/web-client.md "Quality".

// scale: render resolution vs the CSS size; fps: frame cap; post: the bloom + CRT chain (two more full-screen
// passes and five small ones); dpr: device-pixel cap; grain: phosphor noise in the afterglow.
export const LEVELS = [
  { name: 'LOW', scale: 0.5, fps: 30, post: false, dpr: 1, grain: false },
  { name: 'MEDIUM', scale: 1, fps: 60, post: false, dpr: 1, grain: true },
  { name: 'HIGH', scale: 1, fps: 60, post: true, dpr: 2, grain: true },
];
export const FLOOR_SCALE = 0.35;     // LOW that still can't hold its cap renders smaller yet

// Where to start: software GL (no GPU) starts LOW, a small ARM board MEDIUM, anything else HIGH.
export function initialLevel({ renderer = '', cores = 8, memory = 8 } = {}) {
  if (/swiftshader|llvmpipe|software|basic render/i.test(renderer)) return 0;
  if (/videocore|v3d|mali|adreno|powervr/i.test(renderer) || cores <= 4 || memory <= 4) return 1;
  return 2;
}

export class Governor {
  // level: where to start; auto false pins it (the setup screen's HIGH / MEDIUM / LOW).
  constructor(level = 2, auto = true) {
    this.level = level;
    this.auto = auto;
    this.scale = LEVELS[level].scale;
    this.reset();
  }

  reset() { this.acc = 0; this.frames = 0; this.bad = 0; this.fps = 0; this.settle = 2; }
  get q() { return { ...LEVELS[this.level], scale: this.scale, level: this.level }; }
  set(level, auto) { this.level = level; this.auto = auto; this.scale = LEVELS[level].scale; this.reset(); }

  // One rendered frame took dt seconds (the time since the last one). Returns true when the level changed.
  // A level is too much when a whole second averages under 75 % of its cap, three seconds running (two after
  // a change are ignored: shaders compile, buffers resize). Hidden tabs and long stalls don't count.
  frame(dt) {
    if (!(dt > 0) || dt > 1) { this.acc = 0; this.frames = 0; return false; }
    this.acc += dt;
    this.frames++;
    if (this.acc < 1) return false;
    this.fps = this.frames / this.acc;
    this.acc = 0;
    this.frames = 0;
    if (this.settle > 0) { this.settle--; return false; }
    if (!this.auto) return false;
    const cap = LEVELS[this.level].fps;
    this.bad = this.fps < cap * 0.75 ? this.bad + 1 : 0;
    if (this.bad < 3) return false;
    this.bad = 0;
    this.settle = 2;
    if (this.level > 0) {
      this.level--;
      this.scale = LEVELS[this.level].scale;
      return true;
    }
    if (this.scale > FLOOR_SCALE) { this.scale = FLOOR_SCALE; return true; }
    return false;
  }
}
