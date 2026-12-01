// Cockpit mode: the view from one aircraft over real terrain. The data is exactly the cart's (a terrain patch,
// a track every 2 s, strips of new cells as it moves: lode/ui/cockpit.md); the cart draws it as Voxel Space, this
// draws the same wrapping 128 x 128 buffer as a lit 3D height field with fog, a banking sky, stars and city
// lights. Lode: lode/web/web-client.md "Cockpit".
import { AR, url, decodeTerrain, decodeTrack, decodeStrip, decodeDetail } from './proto.js';
import { program, FULL_VS, mat4 } from './gl.js';
import { rgb } from './themes.js';
import { Camera, TerrainBuffer, fromHome, TRACK_SECS } from './camera.js';

const N = AR.TN;
const FOVY = 0.96;                  // ~55 degrees: about the cart's 90-degree view across a 16:9 screen
const FAR = 62;                     // cells: the buffer holds 64 each way
const LOOK_DOWN = 0.085;            // radians: the nose sits a little under the horizon, as from a flight deck

const SKY_FS = `
in vec2 v_uv; out vec4 o;
uniform vec3 u_right, u_up, u_fwd, u_deep, u_mid, u_pale;
uniform float u_tan, u_aspect, u_time, u_stars, u_fade;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
void main() {
  vec2 s = v_uv * 2.0 - 1.0;
  vec3 ray = normalize(u_fwd + u_right * s.x * u_tan * u_aspect + u_up * s.y * u_tan);
  float e = ray.z;
  // three bands, as the cart's sky: pale at the horizon, deep overhead; below it, haze
  vec3 c = mix(u_pale, u_mid, smoothstep(0.0, 0.11, e));
  c = mix(c, u_deep, smoothstep(0.08, 0.36, e));
  c = mix(c, u_pale * 0.92, smoothstep(0.0, -0.05, e));
  c += u_pale * 0.05 * exp(-abs(e) * 30.0);
  if (u_stars > 0.0 && e > 0.02) {
    vec2 sp = vec2(atan(ray.x, ray.y), asin(e)) * 70.0;
    vec2 id = floor(sp), f = fract(sp) - 0.5;
    float h = hash(id);
    float star = step(0.93, h) * smoothstep(0.16, 0.0, length(f + (vec2(hash(id + 3.1), hash(id + 7.7)) - 0.5) * 0.6));
    c += vec3(0.9, 0.95, 1.0) * star * u_stars * (0.6 + 0.4 * sin(u_time * 2.0 + h * 40.0)) * smoothstep(0.02, 0.2, e);
  }
  o = vec4(c * u_fade, 1.0);
}`;

// The height field: a 128 x 128 lattice that follows the camera a cell at a time and reads its heights from the
// wrapping buffer, exactly as the cart indexes it ((y & 127) * 128 + (x & 127)).
const TERRAIN_VS = `
layout(location=0) in vec2 a_grid;
uniform sampler2D u_h;
uniform ivec2 u_cell0;
uniform float u_lv;
uniform mat4 u_vp;
out vec3 v_rel; out vec3 v_n;
float H(ivec2 c) { return texelFetch(u_h, c & 127, 0).r * 255.0 * u_lv; }
void main() {
  ivec2 cell = u_cell0 + ivec2(a_grid);
  float h = H(cell);
  v_n = vec3(H(cell - ivec2(1, 0)) - H(cell + ivec2(1, 0)), H(cell - ivec2(0, 1)) - H(cell + ivec2(0, 1)), 2.0);
  v_rel = vec3(a_grid + 0.5, h);
  gl_Position = u_vp * vec4(v_rel, 1.0);
}`;
const TERRAIN_FS = `
in vec3 v_rel; in vec3 v_n; out vec4 o;
uniform sampler2D u_c;
uniform ivec2 u_cell0;
uniform vec2 u_win0;
uniform vec3 u_cam, u_fog, u_light;
uniform float u_far, u_night, u_time, u_detail, u_fade;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
void main() {
  vec2 wrapped = v_rel.xy + vec2(u_cell0 & 127);
  float dist = length(v_rel - u_cam);
  // colours: bilinear between cells, sharpened, so fields and bands keep an edge instead of smearing
  vec2 t = wrapped - 0.5, tf = smoothstep(0.18, 0.82, fract(t));
  vec3 col = texture(u_c, (floor(t) + 0.5 + tf) / 128.0).rgb;
  // light from the north-west (where the relay shades from): the smooth normal, with the facet's own mixed in
  vec3 n = normalize(vec3(v_n.xy * 2.2, v_n.z));
  if (u_detail > 0.0) {
    vec3 fn = normalize(cross(dFdx(v_rel), dFdy(v_rel)));
    fn = normalize(vec3(fn.xy * sign(fn.z) * 2.2, abs(fn.z)));
    n = normalize(mix(n, fn, 0.55));
    // grain of the land, fading with distance so it never shimmers
    float d = vnoise(wrapped * 2.7) * 0.6 + vnoise(wrapped * 9.1) * 0.4;
    col *= 1.0 + (d - 0.5) * 0.34 * exp(-dist / 22.0);
  }
  col *= 0.60 + 0.72 * clamp(dot(n, normalize(vec3(-0.55, 0.55, 0.62))), 0.0, 1.0);

  // city and runway lights: a point of light in each lit cell, when the relay's palette says it's dark out
  if (u_night > 0.0) {
    ivec2 ci = ivec2(floor(wrapped)) & 127;
    float lit = texelFetch(u_c, ci, 0).a;
    if (lit > 0.5) {
      // scattered in its cell, each its own size and warmth, so a city reads as lights and not as a lattice
      float h1 = hash(vec2(ci)), h2 = hash(vec2(ci) + 9.3), h3 = hash(vec2(ci) + 4.1);
      vec2 f = fract(wrapped) - 0.5 + (vec2(h1, h2) - 0.5) * 0.62;
      float tw = 0.85 + 0.15 * sin(u_time * 3.0 + h3 * 30.0);
      vec3 lc = mix(u_light, vec3(0.85, 0.92, 1.0), step(0.86, h3));
      col += lc * u_night * tw * smoothstep(0.10 + 0.14 * h3, 0.02, length(f)) * (1.1 + 0.9 * h1);
    }
  }

  float fog = smoothstep(u_far * 0.34, u_far, dist);
  // cells the stream hasn't reached yet (outside the buffer's window) are haze, not wrapped terrain
  vec2 w = v_rel.xy - u_win0;
  float inside = step(0.0, w.x) * step(w.x, 128.0) * step(0.0, w.y) * step(w.y, 128.0);
  o = vec4(mix(u_fog, mix(col, u_fog, fog), inside) * u_fade, 1.0);
}`;

const luma = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];

export class Cockpit {
  constructor(gl, fetchBin) {
    this.gl = gl;
    this.fetchBin = fetchBin;           // (url) -> Promise<ArrayBuffer>
    this.sky = program(gl, FULL_VS, SKY_FS);
    this.terrain = program(gl, TERRAIN_VS, TERRAIN_FS);
    this.fullVao = gl.createVertexArray();

    // lattice: (N + 1)^2 vertices, two triangles a cell
    const verts = new Float32Array((N + 1) * (N + 1) * 2), idx = new Uint16Array(N * N * 6);
    for (let j = 0, k = 0; j <= N; j++) for (let i = 0; i <= N; i++) { verts[k++] = i; verts[k++] = j; }
    for (let j = 0, k = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i;
        idx[k++] = a; idx[k++] = a + 1; idx[k++] = a + N + 1; idx[k++] = a + 1; idx[k++] = a + N + 2; idx[k++] = a + N + 1;
      }
    }
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.indices = idx.length;

    const tex = (filter, wrap) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      return t;
    };
    this.hTex = tex(gl.NEAREST, gl.REPEAT);
    this.cTex = tex(gl.LINEAR, gl.REPEAT);
    this.rgba = new Uint8Array(N * N * 4);

    this.buf = new TerrainBuffer();
    this.cam = new Camera();
    this.active = false;
    this.uploaded = -1;
  }

  // ------------------------------------------------------------ the session

  // Start riding an aircraft. opts: { home, rideSecs (ambient: ends by itself), noticeSeen(): id,
  // onNotice(), onEnd(reason, byUser) }. Resolves false if the ride can't start (no terrain, not in the feed).
  async enter(icao, now, opts) {
    this.icao = icao; this.opts = opts;
    this.gen = (this.gen || 0) + 1;
    this.cam.reset();
    this.status = 'LOADING'; this.ident = ''; this.hud = null;
    this.started = now; this.fade = 0; this.frames = 0; this.fps = 0; this.fpsAt = now;
    this.nextTrack = 0; this.nextStrip = 0; this.patchAt = -1e9; this.busy = false; this.reloadFailAt = -1e9;
    this.active = true;
    const gen = this.gen;
    if (!await this.loadPatch(now)) { if (gen === this.gen) this.active = false; return false; }
    if (gen !== this.gen) return false;
    await this.track(now);
    if (gen !== this.gen) return false;
    if (!this.cam.ready) { this.active = false; return false; }
    this.fetchBin(url.detail(icao)).then((b) => {            // the HUD's ident: type + the operator's first word
      if (gen !== this.gen) return;
      const d = decodeDetail(b);
      if (d.dflags & AR.D_FOUND) this.ident = `${d.type}  ${d.owner.split(' ')[0].slice(0, 9)}`.trim();
    }).catch(() => {});
    return true;
  }

  leave() { this.active = false; this.gen++; }

  async loadPatch(now) {
    const gen = this.gen;
    try {
      const p = decodeTerrain(await this.fetchBin(url.terrain(this.icao)));
      if (gen !== this.gen) return false;
      this.buf.load(p);
      this.cam.setScale(p.cellM, p.levelCm / 100);
      this.cam.ready = false;                                 // positions snap to the new grid
      this.setPalette(p);
      this.patchAt = now; this.fade = 0;
      return true;
    } catch (e) {
      this.reloadFailAt = now;
      return false;
    }
  }

  async track(now) {
    const gen = this.gen;
    try {
      const k = decodeTrack(await this.fetchBin(url.track(this.icao, this.buf.patch.key, this.opts.noticeSeen())));
      if (gen !== this.gen) return;
      if (k.kflags & AR.K_FOUND) { this.cam.fix(k, performance.now() / 1000); this.last = k; }
      if (k.kflags & AR.K_NOTICE) this.opts.onNotice();
    } catch (e) { /* the camera flies on; SIGNAL LOST after 20 s without a fix */ }
  }

  // The patch's palette -> the colour texture's lookup, the sky, and whether lights shine.
  setPalette(p) {
    this.pal = p.pal.map(rgb);
    const ground = [6, 7, 8, 9, 10, 11].reduce((s, i) => s + luma(this.pal[i]), 0) / 6;
    this.night = luma(this.pal[14]) > 1.5 * ground + 0.04 ? Math.min(1, luma(this.pal[14]) / (ground + 0.05) / 3) : 0;
    this.stars = Math.max(0, 1 - luma(this.pal[1]) * 6);
    this.approach = p.cellM <= 60;
  }

  // ------------------------------------------------------------ every frame

  // Advance the ride: camera, fetches, exits. Returns false once it's over.
  update(now, dt) {
    if (!this.active) return false;
    const cam = this.cam, buf = this.buf, ground = (x, y) => buf.level(x, y);
    cam.step(dt, ground);
    this.fade = Math.min(1, this.fade + dt * 2.5);
    this.frames++;
    if (now - this.fpsAt >= 1) { this.fps = this.frames / (now - this.fpsAt); this.frames = 0; this.fpsAt = now; }

    if (this.opts.rideSecs && now - this.started > this.opts.rideSecs) return this.end('time', false);
    if (cam.ready && cam.lost(now)) return this.end('SIGNAL LOST', false);

    if (!this.busy && cam.ready) {
      const after = (pr) => { this.busy = true; pr.finally(() => { this.busy = false; }); };
      const agl = cam.agl(ground), [lx, ly] = buf.lag(cam.x, cam.y);
      const behind = Math.max(Math.abs(lx), Math.abs(ly));
      if ((cam.needsNewPatch(agl) || behind >= 40) && now - this.patchAt > 10 && now - this.reloadFailAt > 10) {
        after(this.loadPatch(now).then((ok) => ok && this.track(now)));
        this.nextTrack = now + TRACK_SECS;
      } else if (now >= this.nextTrack) {
        this.nextTrack = now + TRACK_SECS;
        after(this.track(now));
      } else if (now >= this.nextStrip) {
        const req = buf.want(cam.x, cam.y);
        if (req) {
          this.nextStrip = now + 0.3;
          const gen = this.gen, key = buf.patch.key;
          after(this.fetchBin(url.strip(key, req.x, req.y, req.w, req.h)).then((b) => {
            if (gen === this.gen && key === buf.patch.key) buf.spread(req, decodeStrip(b, req.w, req.h));
          }).catch(() => { this.nextStrip = now + 2; }));
        }
      }
    }

    if (this.last && cam.ready) {
      const k = this.last, h = fromHome(buf.patch.key, buf.patch.cellM, cam.x, cam.y, this.opts.home);
      this.hud = {
        cs: k.cs, emerg: !!(k.kflags & AR.K_EMERG), ident: this.ident,
        alt: k.kflags & AR.K_GROUND ? 'GND' : k.kflags & AR.K_ALT_UNK ? '--' : k.alt * 25,
        gs: k.gs, vs: k.vrate, hdg: cam.heading, bank: Math.round(cam.bank), from: h, fps: this.fps,
        flat: !!(buf.patch.tflags & AR.T_FLAT), cellM: buf.patch.cellM,
      };
    }
    return true;
  }

  end(reason, byUser) {
    if (!this.active) return false;
    this.active = false; this.gen++;
    this.opts.onEnd(reason, byUser);
    return false;
  }

  // Draw into the bound target (tw x th pixels); detail: the land's grain and facets (not on LOW).
  // Returns the post options for this frame.
  draw(tw, th, time, detail = true) {
    const gl = this.gl, cam = this.cam, buf = this.buf;
    if (!buf.patch || !cam.ready) {
      gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      return {};
    }
    if (this.uploaded !== buf.version) {
      const pal = this.pal, out = this.rgba, dark = this.night > 0;
      let under = pal[6];                                      // the ground a light stands on: its neighbour's colour
      for (let i = 0; i < N * N; i++) {
        const ci = buf.c[i] & 15, lit = dark && ci === 14;
        if (!lit) under = pal[ci];
        const c = lit ? under : pal[ci];
        out[i * 4] = c[0] * 255; out[i * 4 + 1] = c[1] * 255; out[i * 4 + 2] = c[2] * 255; out[i * 4 + 3] = lit ? 255 : 0;
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D, this.hTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, N, N, 0, gl.RED, gl.UNSIGNED_BYTE, buf.h);
      gl.bindTexture(gl.TEXTURE_2D, this.cTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, out);
      this.uploaded = buf.version;
    }

    // camera axes: heading clockwise from north, pitch up, bank right wing down
    const th0 = cam.heading * 2 * Math.PI, ph = cam.pitch - LOOK_DOWN, bk = cam.bank * Math.PI / 180;
    const fwd = [Math.sin(th0) * Math.cos(ph), Math.cos(th0) * Math.cos(ph), Math.sin(ph)];
    const r0 = [Math.cos(th0), -Math.sin(th0), 0];
    const u0 = [r0[1] * fwd[2] - r0[2] * fwd[1], r0[2] * fwd[0] - r0[0] * fwd[2], r0[0] * fwd[1] - r0[1] * fwd[0]];
    const right = [0, 1, 2].map((i) => r0[i] * Math.cos(bk) - u0[i] * Math.sin(bk));
    const up = [0, 1, 2].map((i) => u0[i] * Math.cos(bk) + r0[i] * Math.sin(bk));
    const lv = buf.levelM / buf.patch.cellM, aspect = tw / th;
    const cx0 = Math.floor(cam.x) - N / 2, cy0 = Math.floor(cam.y) - N / 2;
    const eye = [cam.x - cx0, cam.y - cy0, cam.z * lv];
    const vp = mat4.mul(mat4.perspective(FOVY, aspect, 0.03, FAR * 1.6), mat4.view(right, up, fwd, eye));
    const fog = this.pal[3].map((v) => v * 0.92);

    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.sky.p);
    let u = this.sky.u;
    gl.uniform3fv(u.u_right, right); gl.uniform3fv(u.u_up, up); gl.uniform3fv(u.u_fwd, fwd);
    gl.uniform3fv(u.u_deep, this.pal[1]); gl.uniform3fv(u.u_mid, this.pal[2]); gl.uniform3fv(u.u_pale, this.pal[3]);
    gl.uniform1f(u.u_tan, Math.tan(FOVY / 2)); gl.uniform1f(u.u_aspect, aspect);
    gl.uniform1f(u.u_time, time); gl.uniform1f(u.u_stars, this.stars); gl.uniform1f(u.u_fade, this.fade);
    gl.bindVertexArray(this.fullVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.terrain.p);
    u = this.terrain.u;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.hTex); gl.uniform1i(u.u_h, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.cTex); gl.uniform1i(u.u_c, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform2i(u.u_cell0, cx0, cy0);
    gl.uniform2f(u.u_win0, buf.wx - cx0, buf.wy - cy0);
    gl.uniform1f(u.u_lv, lv);
    gl.uniformMatrix4fv(u.u_vp, false, vp);
    gl.uniform3fv(u.u_cam, eye); gl.uniform3fv(u.u_fog, fog); gl.uniform3fv(u.u_light, this.pal[14]);
    gl.uniform1f(u.u_far, FAR); gl.uniform1f(u.u_night, this.night); gl.uniform1f(u.u_time, time);
    gl.uniform1f(u.u_detail, detail ? 1 : 0); gl.uniform1f(u.u_fade, this.fade);
    gl.bindVertexArray(this.vao);
    gl.drawElements(gl.TRIANGLES, this.indices, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
    return { bloom: this.night > 0 ? 1.1 : 0.35, knee: this.night > 0 ? 0.42 : 0.8, lines: 0, crt: 0.5, vignette: 0.55 };
  }
}
