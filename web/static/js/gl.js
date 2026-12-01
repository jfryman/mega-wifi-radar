// Small WebGL2 helpers and the post chain HIGH quality adds (scene target -> bloom -> CRT composite).
// No dependencies.
// Lode: lode/web/web-client.md "Rendering".

export function program(gl, vs, fs) {
  const mk = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, `#version 300 es\nprecision highp float;\nprecision highp int;\n${src}`);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(`shader: ${gl.getShaderInfoLog(s)}\n${src.split('\n').map((l, i) => `${i + 2}: ${l}`).join('\n')}`);
    }
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(p)}`);
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, '');
    u[name] = gl.getUniformLocation(p, name);
  }
  return { p, u };
}

export function target(gl, w, h, filter = gl.LINEAR) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  return { tex, fb, w, h, depth: null };
}

export function withDepth(gl, t) {
  t.depth = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, t.depth);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, t.w, t.h);
  gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, t.depth);
  return t;
}

export function freeTarget(gl, t) {
  if (!t) return;
  gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb);
  if (t.depth) gl.deleteRenderbuffer(t.depth);
}

// One triangle that covers the screen: v_uv 0..1.
export const FULL_VS = `
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const BRIGHT_FS = `
in vec2 v_uv; out vec4 o;
uniform sampler2D u_tex; uniform float u_knee;
void main() {
  vec3 c = texture(u_tex, v_uv).rgb;
  float l = max(c.r, max(c.g, c.b));
  o = vec4(c * smoothstep(u_knee, u_knee + 0.35, l), 1.0);
}`;

const BLUR_FS = `
in vec2 v_uv; out vec4 o;
uniform sampler2D u_tex; uniform vec2 u_dir;
void main() {
  vec3 c = texture(u_tex, v_uv).rgb * 0.227;
  c += (texture(u_tex, v_uv + u_dir * 1.385).rgb + texture(u_tex, v_uv - u_dir * 1.385).rgb) * 0.316;
  c += (texture(u_tex, v_uv + u_dir * 3.231).rgb + texture(u_tex, v_uv - u_dir * 3.231).rgb) * 0.070;
  o = vec4(c, 1.0);
}`;

// The last pass: the scene, plus bloom, through a CRT-ish glass (slight barrel curve on the glow only via
// vignette, scan lines, a touch of colour fringing). Every effect has a uniform switch so LOW costs one fetch.
const FINAL_FS = `
in vec2 v_uv; out vec4 o;
uniform sampler2D u_scene; uniform sampler2D u_bloom;
uniform float u_bloomAmt, u_crt, u_vignette, u_lines;
uniform vec2 u_px;
void main() {
  vec3 c;
  if (u_crt > 0.0) {
    vec2 d = (v_uv - 0.5) * u_px * 1.2 * u_crt;
    c = vec3(texture(u_scene, v_uv + d).r, texture(u_scene, v_uv).g, texture(u_scene, v_uv - d).b);
  } else {
    c = texture(u_scene, v_uv).rgb;
  }
  if (u_bloomAmt > 0.0) c += texture(u_bloom, v_uv).rgb * u_bloomAmt;
  if (u_lines > 0.0) c *= 1.0 - u_lines * (0.5 + 0.5 * sin(gl_FragCoord.y * 3.14159));
  vec2 q = v_uv - 0.5;
  c *= 1.0 - u_vignette * dot(q, q) * 1.6;
  o = vec4(c, 1.0);
}`;

export class Post {
  constructor(gl) {
    this.gl = gl;
    this.bright = program(gl, FULL_VS, BRIGHT_FS);
    this.blur = program(gl, FULL_VS, BLUR_FS);
    this.final = program(gl, FULL_VS, FINAL_FS);
    this.scene = null; this.a = null; this.b = null;
    this.vao = gl.createVertexArray();
  }

  // (Re)allocate for a canvas size; depth for the 3D view.
  resize(w, h, depth) {
    const gl = this.gl;
    const sw = w, sh = h;                 // the canvas already carries the quality's render scale
    if (this.scene && this.scene.w === sw && this.scene.h === sh && !!this.scene.depth === !!depth) return;
    freeTarget(gl, this.scene); freeTarget(gl, this.a); freeTarget(gl, this.b);
    this.scene = target(gl, sw, sh);
    if (depth) withDepth(gl, this.scene);
    const bw = Math.max(2, sw >> 2), bh = Math.max(2, sh >> 2);
    this.a = target(gl, bw, bh); this.b = target(gl, bw, bh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // Draw into the scene target.
  begin() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.fb);
    gl.viewport(0, 0, this.scene.w, this.scene.h);
  }

  // Bloom and composite to the canvas. o: { bloom, knee, crt, vignette, lines }.
  end(canvasW, canvasH, o) {
    const gl = this.gl;
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    if (this.a) {
      const pass = (prog, src, dst, set) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
        gl.viewport(0, 0, dst.w, dst.h);
        gl.useProgram(prog.p);
        gl.bindTexture(gl.TEXTURE_2D, src.tex);
        gl.uniform1i(prog.u.u_tex, 0);
        set();
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      };
      pass(this.bright, this.scene, this.a, () => gl.uniform1f(this.bright.u.u_knee, o.knee ?? 0.35));
      for (let i = 0; i < 2; i++) {
        pass(this.blur, this.a, this.b, () => gl.uniform2f(this.blur.u.u_dir, (1 + i) / this.a.w, 0));
        pass(this.blur, this.b, this.a, () => gl.uniform2f(this.blur.u.u_dir, 0, (1 + i) / this.a.h));
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvasW, canvasH);
    const f = this.final;
    gl.useProgram(f.p);
    gl.bindTexture(gl.TEXTURE_2D, this.scene.tex);
    gl.uniform1i(f.u.u_scene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.a ? this.a.tex : this.scene.tex);
    gl.uniform1i(f.u.u_bloom, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1f(f.u.u_bloomAmt, this.a ? (o.bloom ?? 0.8) : 0);
    gl.uniform1f(f.u.u_crt, o.crt ?? 1);
    gl.uniform1f(f.u.u_vignette, o.vignette ?? 0.5);
    gl.uniform1f(f.u.u_lines, o.lines ?? 0.08);
    gl.uniform2f(f.u.u_px, 1 / canvasW, 1 / canvasH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

// ---------------------------------------------------------------- 4x4 matrices, column-major

export const mat4 = {
  perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  },
  // A view matrix from the camera's right, up and forward axes (world space) and its position.
  view(r, u, f, p) {
    return new Float32Array([
      r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0,
      -(r[0] * p[0] + r[1] * p[1] + r[2] * p[2]), -(u[0] * p[0] + u[1] * p[1] + u[2] * p[2]),
      f[0] * p[0] + f[1] * p[1] + f[2] * p[2], 1]);
  },
  mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
      }
    }
    return o;
  },
};
