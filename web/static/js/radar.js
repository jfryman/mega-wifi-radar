// The radar scope: a phosphor disc drawn by one fragment shader (rings, the sweep and its afterglow, weather),
// the video map as anti-aliased lines, blips and trails as instanced sprites, all excited by the sweep as it
// passes; data tags and labels go on a 2D canvas above. What is drawn and when is the cart's
// (lode/ui/screen-layout.md); how it looks is this file. Lode: lode/web/web-client.md "Radar".
import { AR } from './proto.js';
import { program, target, freeTarget, FULL_VS } from './gl.js';
import { css } from './themes.js';
import { tagLines, band, SWEEP_SECS, TRAIL_N } from './traffic.js';

// Shared by every scope shader: how brightly the sweep's afterglow lights a point (1 at the line, 0 once the
// tail has passed), and the tail's colour there, through the theme's nine glow slots.
const SWEEP_GLSL = `
uniform float u_sweep, u_sweepOn;
uniform vec3 u_glow[9];
const float TAIL = 0.24;
float behindOf(vec2 p) { return fract(u_sweep - atan(p.x, p.y) / 6.2831853); }
float glowAt(float behind) { float g = 1.0 - smoothstep(0.0, TAIL, behind); return u_sweepOn * g * g; }
vec3 glowCol(float behind) {
  float f = clamp(behind / TAIL, 0.0, 1.0) * 8.0;
  int i = int(f);
  return mix(u_glow[i], u_glow[min(i + 1, 8)], fract(f));
}`;

// The scope's static layer, drawn once into a texture whenever the theme, the weather or the layout changes:
// rgb = the background (bezel, disc, weather), a = the line mask (rings, ticks, the home cross). The per-frame
// pass then only adds what moves, the sweep, so a weak GPU (the kiosk's Pi) pays for one texture fetch and a
// little arithmetic per pixel, not for the whole scope.
const STATIC_FS = `
in vec2 v_uv; out vec4 o;
uniform vec2 u_centre; uniform float u_radius, u_wxOn, u_light;
uniform vec3 u_bg, u_ring, u_wxCol;
uniform sampler2D u_wx;
void main() {
  vec2 p = (gl_FragCoord.xy - u_centre) / u_radius;
  float r = length(p), px = 1.0 / u_radius;
  // the bezel: the theme's background, darker, with the rim's light spilling onto it
  vec3 bezel = u_bg * mix(0.3, 0.82, u_light) + u_ring * exp(-max(r - 1.0, 0.0) * 22.0) * 0.22 * (1.0 - u_light);
  if (r > 1.0 + 2.0 * px) { o = vec4(bezel, 0.0); return; }
  vec3 c = u_bg * (1.0 + 0.25 * (1.0 - r * r) * (1.0 - u_light));

  // weather: stippled cells, the dots growing with the level (sampled smoothly, so cells don't show as squares)
  if (u_wxOn > 0.0) {
    vec2 uv = vec2(p.x, -p.y) * 0.5 + 0.5;
    float lv = texture(u_wx, uv).r * 255.0;
    if (lv > 0.3) {
      vec2 q = fract(uv * 104.0) - 0.5;
      float rad = 0.16 + 0.11 * min(lv, 3.0), aa = 104.0 * px * 0.75;
      float dotm = 1.0 - smoothstep(rad - aa, rad + aa, length(q));
      float a = smoothstep(0.3, 0.9, lv);
      c = mix(c, u_wxCol * (0.75 + 0.2 * lv), a * (0.16 + 0.07 * lv + dotm * 0.62));
    }
  }

  // range rings (5), the rim brighter; ticks every 10 degrees, longer every 30; the home cross
  float rr = r * 5.0, k = floor(rr + 0.5);
  float ring = k >= 1.0 ? 1.0 - smoothstep(0.7 * px, 1.7 * px, abs(rr - k) / 5.0) : 0.0;
  if (k >= 5.0) ring = 1.0 - smoothstep(1.2 * px, 2.4 * px, abs(r - 1.0));
  float ang = atan(p.x, p.y) / 6.2831853;
  float t10 = abs(fract(ang * 36.0 + 0.5) - 0.5) / 36.0 * 6.2831853 * r;
  float t30 = abs(fract(ang * 12.0 + 0.5) - 0.5) / 12.0 * 6.2831853 * r;
  float tick = (1.0 - smoothstep(0.6 * px, 1.5 * px, t10)) * step(0.972, r)
             + (1.0 - smoothstep(0.8 * px, 1.8 * px, t30)) * step(0.95, r);
  vec2 ap = abs(p);
  float cross = (1.0 - smoothstep(0.6 * px, 1.6 * px, min(ap.x, ap.y))) * step(max(ap.x, ap.y), 0.022);
  float edge = smoothstep(1.0 - px, 1.0 + 2.0 * px, r);
  o = vec4(mix(c, bezel, edge), clamp(max(ring, max(tick, cross)), 0.0, 1.0) * (1.0 - edge));
}`;

// Every frame: the static layer, lit by the sweep (the afterglow washes the phosphor and excites the lines).
const SCOPE_FS = `
in vec2 v_uv; out vec4 o;
uniform vec2 u_centre; uniform float u_radius, u_time, u_grain;
uniform vec3 u_ring;
uniform sampler2D u_static;
${SWEEP_GLSL}
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
void main() {
  vec4 st = texelFetch(u_static, ivec2(gl_FragCoord.xy), 0);
  vec2 p = (gl_FragCoord.xy - u_centre) / u_radius;
  float r = length(p), px = 1.0 / u_radius;
  if (u_sweepOn < 0.5 || r > 1.0 + 2.0 * px) { o = vec4(mix(st.rgb, u_ring, st.a), 1.0); return; }
  float behind = behindOf(p), g = glowAt(behind) * (1.0 - smoothstep(1.0 - px, 1.0 + 2.0 * px, r));
  vec3 gc = glowCol(behind);
  // a little grain so the afterglow reads as a tube, not a gradient
  float n = u_grain > 0.0 ? hash(floor(gl_FragCoord.xy * 0.5) + floor(u_time * 24.0)) : 0.5;
  vec3 c = st.rgb + gc * g * (0.30 + 0.16 * n);
  c = mix(c, u_ring * (1.0 + 1.6 * g) + gc * g * 0.55, st.a);
  // the line itself: a hot core on the leading edge
  float d = min(behind, 1.0 - behind) * 6.2831853 * r;
  c += u_glow[0] * exp(-(d * d) / (2.2 * px * px)) * 1.15 * smoothstep(0.0, 0.03, r) * step(r, 1.0);
  o = vec4(c, 1.0);
}`;

// Video map lines: quads two pixels wider than the line, the edge smoothed in the fragment shader.
const LINE_VS = `
layout(location=0) in vec2 a_p; layout(location=1) in vec2 a_n; layout(location=2) in vec3 a_s;   // side, along, class
uniform vec2 u_centre, u_res; uniform float u_radius;
out vec2 v_p; out vec3 v_s; out float v_hw;
void main() {
  float hw = a_s.z < 0.5 ? 1.6 : 0.9;
  hw *= max(1.0, u_radius / 420.0);
  v_hw = hw; v_p = a_p; v_s = vec3(a_s.x * (hw + 1.0), a_s.y * u_radius, a_s.z);
  vec2 px = u_centre + a_p * u_radius + a_n * a_s.x * (hw + 1.0);
  gl_Position = vec4(px / u_res * 2.0 - 1.0, 0.0, 1.0);
}`;
const LINE_FS = `
in vec2 v_p; in vec3 v_s; in float v_hw; out vec4 o;
uniform vec3 u_col; uniform float u_radius;
${SWEEP_GLSL}
void main() {
  float a = 1.0 - smoothstep(v_hw - 0.5, v_hw + 0.5, abs(v_s.x));
  if (v_s.z > 0.5 && v_s.z < 1.5) a *= step(mod(v_s.y, u_radius * 0.032), u_radius * 0.016);   // centrelines: dashed
  float b = behindOf(v_p), g = glowAt(b);
  o = vec4(u_col * (1.0 + 1.4 * g) + glowCol(b) * g * 0.4, a * (v_s.z > 1.5 ? 0.75 : 1.0));
}`;

// Sprites: one instanced quad each. shape 0 soft dot (trail), 1 blip, 2 ring (emergency), 3 selection brackets.
const SPRITE_VS = `
layout(location=0) in vec2 a_q; layout(location=1) in vec4 a_i; layout(location=2) in vec4 a_c;   // x, y, size px, shape; rgb, a
uniform vec2 u_centre, u_res; uniform float u_radius;
out vec2 v_q; out vec4 v_c; out float v_shape, v_size;
void main() {
  v_q = a_q; v_c = a_c; v_shape = a_i.w; v_size = a_i.z;
  vec2 px = u_centre + a_i.xy * u_radius + a_q * a_i.z;
  gl_Position = vec4(px / u_res * 2.0 - 1.0, 0.0, 1.0);
}`;
const SPRITE_FS = `
in vec2 v_q; in vec4 v_c; in float v_shape, v_size; out vec4 o;
void main() {
  float l = length(v_q), a, aa = 1.5 / v_size;
  if (v_shape < 0.5) a = 1.0 - smoothstep(0.45, 1.0, l);
  else if (v_shape < 1.5) a = (1.0 - smoothstep(0.30, 0.30 + aa, l)) + 0.55 * exp(-l * l * 5.0) * (1.0 - smoothstep(0.8, 1.0, l));
  else if (v_shape < 2.5) a = 1.0 - smoothstep(0.0, aa * 1.6, abs(l - 0.82));
  else {
    vec2 q = abs(v_q);
    float edge = 1.0 - smoothstep(0.0, aa * 1.4, abs(max(q.x, q.y) - 0.86));
    a = edge * step(0.42, min(q.x, q.y));
  }
  o = vec4(v_c.rgb, clamp(a, 0.0, 1.0) * v_c.a);
}`;

const MAX_SPRITES = 1024;
const TRAIL_A = [0.85, 0.66, 0.5, 0.36, 0.24];

export class RadarView {
  constructor(gl, overlay) {
    this.gl = gl;
    this.overlay = overlay;
    this.ctx = overlay.getContext('2d');
    this.scope = program(gl, FULL_VS, SCOPE_FS);
    this.still = program(gl, FULL_VS, STATIC_FS);
    this.stat = null;                 // the static layer's target
    this.statKey = '';
    this.line = program(gl, LINE_VS, LINE_FS);
    this.sprite = program(gl, SPRITE_VS, SPRITE_FS);
    this.fullVao = gl.createVertexArray();

    this.wxTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.wxTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, AR.WX_N, AR.WX_N, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(AR.WX_N * AR.WX_N));
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    this.wxOn = false;

    this.lineVao = gl.createVertexArray();
    this.lineBuf = gl.createBuffer();
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 28, 8);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 28, 16);
    this.lineVerts = 0;

    this.spriteVao = gl.createVertexArray();
    gl.bindVertexArray(this.spriteVao);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.instBuf = gl.createBuffer();
    this.inst = new Float32Array(MAX_SPRITES * 8);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.inst.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);

    this.tagRects = new Map();      // icao -> the tag's rectangle on screen, for clicks
    this.lastOverlay = 0;
    this.dirty = true;
  }

  // Weather levels (26 x 26, row 0 north), or null for none.
  setWx(levels) {
    const gl = this.gl;
    this.wxOn = !!levels && levels.some((v) => v > 0);
    this.wxVer = (this.wxVer || 0) + 1;
    if (!levels) return;
    gl.bindTexture(gl.TEXTURE_2D, this.wxTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, AR.WX_N, AR.WX_N, gl.RED, gl.UNSIGNED_BYTE, levels);
  }

  // Video map segments (scope pixels of the cart's 208 px block), or null for none.
  setMap(segs) {
    const gl = this.gl, v = [];
    for (const s of segs || []) {
      const x1 = (s.x1 - 104) / 104, y1 = (104 - s.y1) / 104, x2 = (s.x2 - 104) / 104, y2 = (104 - s.y2) / 104;
      let dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1e-6;
      dx /= len; dy /= len;
      const nx = -dy, ny = dx;
      const a = [x1, y1, nx, ny, -1, 0, s.cls], b = [x1, y1, nx, ny, 1, 0, s.cls];
      const c = [x2, y2, nx, ny, -1, len, s.cls], d = [x2, y2, nx, ny, 1, len, s.cls];
      v.push(...a, ...b, ...c, ...b, ...d, ...c);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
    this.lineVerts = v.length / 7;
  }

  // Where the scope sits: centre and radius in CSS pixels of a w x h viewport.
  layout(w, h, rect) { this.w = w; this.h = h; this.rect = rect; this.dirty = true; }

  // Scope position of an aircraft (unit disc, y north), or null outside the range.
  static pos(r, range) {
    const k = 1 / (range * 32), x = r.x * k, y = r.y * k;
    return x * x + y * y <= 1 ? [x, y] : null;
  }

  // The aircraft nearest a CSS-pixel point (its blip or its tag), for clicks.
  hitTest(px, py, traffic, range) {
    for (const [icao, r] of this.tagRects) {
      if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) return icao;
    }
    let best = null, bd = 18 * 18;
    for (const t of traffic.tracks.values()) {
      const p = t.cur && RadarView.pos(t.cur, range);
      if (!p) continue;
      const dx = this.rect.cx + p[0] * this.rect.r - px, dy = this.rect.cy - p[1] * this.rect.r - py;
      if (dx * dx + dy * dy < bd) { bd = dx * dx + dy * dy; best = t.icao; }
    }
    return best;
  }

  // Draw the scope into the bound target (tw x th pixels). s: { theme, sweep, now, time, traffic, range,
  // selected, q }.
  draw(tw, th, s) {
    const gl = this.gl, th_ = s.theme, k = tw / this.w;
    const cx = this.rect.cx * k, cy = th - this.rect.cy * k, rad = this.rect.r * k;
    const sweepOn = th_.sweep ? 1 : 0;
    const common = (pr) => {
      gl.useProgram(pr.p);
      gl.uniform2f(pr.u.u_centre, cx, cy);
      gl.uniform1f(pr.u.u_radius, rad);
      if (pr.u.u_res) gl.uniform2f(pr.u.u_res, tw, th);
      if (pr.u.u_sweep) {
        gl.uniform1f(pr.u.u_sweep, s.sweep);
        gl.uniform1f(pr.u.u_sweepOn, sweepOn);
        gl.uniform3fv(pr.u.u_glow, th_.glow.flat());
      }
    };

    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
    gl.bindVertexArray(this.fullVao);
    gl.activeTexture(gl.TEXTURE0);

    // the static layer, when anything it shows has changed
    const wxOn = this.wxOn && s.wx;
    const key = [tw, th, cx, cy, rad, th_.name, wxOn, this.wxVer].join();
    if (key !== this.statKey) {
      const fb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      if (!this.stat || this.stat.w !== tw || this.stat.h !== th) { freeTarget(gl, this.stat); this.stat = target(gl, tw, th, gl.NEAREST); }
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.stat.fb);
      gl.viewport(0, 0, tw, th);
      common(this.still);
      const v = this.still.u;
      gl.uniform1f(v.u_light, th_.light ? 1 : 0);
      gl.uniform3fv(v.u_bg, th_.bg); gl.uniform3fv(v.u_ring, th_.ring); gl.uniform3fv(v.u_wxCol, th_.wx);
      gl.uniform1f(v.u_wxOn, wxOn ? 1 : 0);
      gl.bindTexture(gl.TEXTURE_2D, this.wxTex); gl.uniform1i(v.u_wx, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.viewport(0, 0, tw, th);
      this.statKey = key;
    }

    common(this.scope);
    const u = this.scope.u;
    gl.uniform1f(u.u_time, s.time);
    gl.uniform1f(u.u_grain, s.q.grain ? 1 : 0);
    gl.uniform3fv(u.u_ring, th_.ring);
    gl.bindTexture(gl.TEXTURE_2D, this.stat.tex); gl.uniform1i(u.u_static, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    if (this.lineVerts && s.map) {
      common(this.line);
      gl.uniform3fv(this.line.u.u_col, th_.map);
      gl.bindVertexArray(this.lineVao);
      gl.drawArrays(gl.TRIANGLES, 0, this.lineVerts);
    }

    // sprites: trails under blips, then markers
    const a = this.inst;
    let n = 0;
    const put = (x, y, size, shape, c, al) => {
      if (n >= MAX_SPRITES) return;
      const o = n++ * 8;
      a[o] = x; a[o + 1] = y; a[o + 2] = size * k; a[o + 3] = shape; a[o + 4] = c[0]; a[o + 5] = c[1]; a[o + 6] = c[2]; a[o + 7] = al;
    };
    const base = Math.max(3.2, this.rect.r / 105), sc = 1 / (s.range * 32);
    for (const t of s.traffic.tracks.values()) {
      for (let i = 0; i < t.trail.length && i < TRAIL_N; i++) {
        const x = t.trail[i].x * sc, y = t.trail[i].y * sc;
        if (x * x + y * y <= 1) put(x, y, base * (0.62 - 0.05 * i), 0, th_.trail, TRAIL_A[i]);
      }
    }
    for (const t of s.traffic.tracks.values()) {
      const p = t.cur && RadarView.pos(t.cur, s.range);
      if (!p) continue;
      const f = t.cur.flags, emerg = f & AR.F_EMERG;
      // brightness follows the time since the sweep crossed the aircraft, through the theme's four blip levels
      const age = th_.blipFade ? Math.min(1, Math.max(0, (s.now - t.hit) / SWEEP_SECS)) : 0;
      const lv = (emerg ? th_.emerg : th_.blip), fi = age * 3, i0 = Math.min(2, Math.floor(fi)), fr = fi - i0;
      let c = [0, 1, 2].map((j) => lv[i0][j] + (lv[i0 + 1][j] - lv[i0][j]) * fr);
      if ((f & AR.F_STALE) && !emerg) c = th_.stale;
      put(p[0], p[1], base * (1.55 - 0.3 * age), 1, c, 1);
      if (emerg) put(p[0], p[1], base * (2.6 + 1.2 * ((s.time * 1.4) % 1)), 2, th_.emerg[0], 1 - ((s.time * 1.4) % 1));
      if (t.icao === s.selected) put(p[0], p[1], base * 2.5, 3, th_.select, 0.8 + 0.2 * Math.sin(s.time * 5));
    }
    if (n) {
      common(this.sprite);
      if (!th_.light) gl.blendFunc(gl.SRC_ALPHA, gl.ONE);       // phosphor adds; an LCD (POCKET) covers
      gl.bindVertexArray(this.spriteVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, a.subarray(0, n * 8));
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    }
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
  }

  // Tags, ring labels and the compass on the 2D canvas. Redrawn only when something changed, at most
  // `hz` times a second. s adds: tags ('ALL' | 'SEL' | 'OFF'), keepOut ({x, y, w, h} in CSS px, or null).
  drawOverlay(s, force) {
    const hz = s.q.level >= 2 ? 12 : 6;
    if (!force && !this.dirty) return;
    if (!force && s.time - this.lastOverlay < 1 / hz) return;
    this.lastOverlay = s.time; this.dirty = false;

    const ctx = this.ctx, th_ = s.theme, { cx, cy, r } = this.rect;
    const dpr = this.overlay.width / this.w;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    const fs = Math.max(11, Math.round(r / 34)), lh = Math.round(fs * 1.12);
    ctx.font = `600 ${fs}px ${getComputedStyle(document.documentElement).getPropertyValue('--mono') || 'monospace'}`;
    ctx.textBaseline = 'top';
    const glow = s.q.level >= 2 && !th_.light;
    const cw = ctx.measureText('0').width;
    const text = (str, x, y, col, a = 1) => {
      if (glow) { ctx.shadowColor = css(col, 0.9); ctx.shadowBlur = fs * 0.55; }
      ctx.fillStyle = css(col, a);
      ctx.fillText(str, x, y);
    };

    // ring labels along the north-east diagonal, compass letters inside the rim
    const d = Math.SQRT1_2;
    for (let i = 1; i <= 5; i++) {
      const rr = (r * i) / 5, v = (s.range * i) / 5;
      text(String(v), cx + rr * d + 4, cy - rr * d - lh + 2, th_.textHigh, 0.5);
    }
    for (const [l, ax, ay] of [['N', 0, -1], ['E', 1, 0], ['S', 0, 1], ['W', -1, 0]]) {
      text(l, cx + ax * (r - fs * 1.5) - cw / 2, cy + ay * (r - fs * 1.5) - fs / 2, th_.textHigh, 0.75);
    }

    // data tags: the first free of four spots around the blip; the selected aircraft's is placed first
    this.tagRects.clear();
    if (s.tags !== 'OFF') {
      const placed = s.keepOut ? [s.keepOut] : [];
      const free = (q) => placed.every((p) => q.x + q.w <= p.x || p.x + p.w <= q.x || q.y + q.h <= p.y || p.y + p.h <= q.y)
        && Math.hypot(q.x + q.w / 2 - cx, q.y + q.h / 2 - cy) < r - fs;
      const typeHalf = th_.leader && Math.floor(s.time / 2) % 2 === 1;
      const tracks = [...s.traffic.tracks.values()].filter((t) => t.cur && RadarView.pos(t.cur, s.range)
        && (s.tags === 'ALL' || t.icao === s.selected));
      tracks.sort((a, b) => (b.icao === s.selected) - (a.icao === s.selected));
      const gap = Math.max(7, r / 60), w = cw * 8, h = lh * 2;
      for (const t of tracks) {
        const p = RadarView.pos(t.cur, s.range), bx = cx + p[0] * r, by = cy - p[1] * r;
        const lead = th_.leader ? gap * 2.2 : gap;
        const spots = [{ x: bx + lead, y: by - h - lead * 0.4 }, { x: bx + lead, y: by + lead * 0.4 },
          { x: bx - lead - w, y: by - h - lead * 0.4 }, { x: bx - lead - w, y: by + lead * 0.4 }];
        const spot = spots.map((q) => ({ ...q, w, h })).find(free);
        if (!spot) continue;
        placed.push(spot);
        this.tagRects.set(t.icao, spot);
        const col = { emerg: th_.textEmerg, low: th_.textLow, mid: th_.textMid, high: th_.textHigh }[band(t.cur)];
        const [l1, l2] = tagLines(t.cur);
        if (th_.leader) {                                   // a data block on a leader line (STARS, ERAM)
          ctx.shadowBlur = 0;
          ctx.strokeStyle = css(col, 0.7); ctx.lineWidth = 1;
          const tx = spot.x < bx ? spot.x + w : spot.x, ty = spot.y + (spot.y < by ? h : 0);
          ctx.beginPath(); ctx.moveTo(bx + Math.sign(tx - bx) * gap * 0.6, by + Math.sign(ty - by) * gap * 0.3);
          ctx.lineTo(tx - Math.sign(tx - bx) * 2, ty); ctx.stroke();
        }
        text(l1, spot.x, spot.y, col);
        text(typeHalf && t.cur.type ? t.cur.type : l2, spot.x, spot.y + lh, col, 0.92);
      }
    }
    ctx.shadowBlur = 0;
  }
}
