/* Copied from ASCII Saver (AsciiSS/src/engine.js). Only change: the two export lines at the end
 * (AsciiRenderer, ASCII_CHARSETS, ASCII_TINTS) so the converter can drive the renderer directly. */
/*
 * ASCII Saver engine
 *  - AsciiRenderer: WebGL renderer that turns a small RGBA "grid" (one texel per
 *    character cell) into glyphs from a pre-rendered font atlas.
 *  - Scenes: procedural generators + video, each filling that grid every frame.
 *  - AsciiSaver: ties a canvas, settings, renderer and scene together.
 *
 * Grid alpha channel: 255 = choose glyph from the brightness ramp,
 *                     0..254 = use that atlas glyph index directly.
 */
(function (global) {
  'use strict';

  const CHARSETS = {
    classic:  ' .:-=+*#%@',
    detailed: ' .\'`^",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$',
    blocks:   ' ░▒▓█',
    binary:   ' .:01',
  };
  const EXTRA_GLYPHS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ<>/\\|=+*:$#@&%?!{}[]^~';

  const TINTS = {
    color: null,
    bw:    [1, 1, 1],
    green: [0.35, 1, 0.45],
    amber: [1, 0.72, 0.2],
  };

  // ------------------------------------------------------------------ renderer
  const VS = `attribute vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }`;

  /* Pass 1 (only for video / drawn scenes): average the source image under each
   * character cell, once per cell, into a cols x rows texture. */
  const FS_CELLS = `
precision mediump float;
uniform sampler2D uSrc;
uniform vec4 uSrcRect;   // where the source sits on screen, in px: x, y, w, h
uniform vec2 uGridSize, uCell;
vec3 srcAt(vec2 px) {
  vec2 uv = (px - uSrcRect.xy) / uSrcRect.zw;
  if (uv.x < 0. || uv.y < 0. || uv.x > 1. || uv.y > 1.) return vec3(0.);
  return texture2D(uSrc, uv).rgb;
}
void main(){
  vec2 cell = vec2(floor(gl_FragCoord.x), uGridSize.y - 1. - floor(gl_FragCoord.y));
  vec2 c = (cell + 0.5) * uCell, q = uCell * 0.25;
  gl_FragColor = vec4((srcAt(c + vec2(-q.x, -q.y)) + srcAt(c + vec2(q.x, -q.y))
                     + srcAt(c + vec2(-q.x,  q.y)) + srcAt(c + vec2(q.x,  q.y))) * 0.25, 1.);
}`;

  /* Pass 2: per screen pixel, one lookup of the cell's color and one of the glyph. */
  const FS = `
precision mediump float;
uniform sampler2D uGrid, uAtlas;
uniform float uFlip;     // 1 when uGrid is the pass-1 texture (stored bottom-up)
uniform vec2 uGridSize, uCell, uRes;
uniform float uRampLen, uGlyphCount, uMono, uGain, uContrast;
uniform vec3 uTint;
void main(){
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 cell = floor(p / uCell);
  if (cell.x >= uGridSize.x || cell.y >= uGridSize.y) { gl_FragColor = vec4(0.,0.,0.,1.); return; }
  vec2 guv = (cell + 0.5) / uGridSize;
  if (uFlip > 0.5) guv.y = 1. - guv.y;
  vec4 g = texture2D(uGrid, guv);
  vec3 rgb = g.rgb;
  float lum = dot(rgb, vec3(0.299, 0.587, 0.114)) * uGain;
  lum = clamp((lum - 0.5) * uContrast + 0.5, 0., 1.);
  float idx = g.a > 0.998 ? floor(lum * (uRampLen - 1.) + 0.5) : floor(g.a * 255. + 0.5);
  vec2 local = (p - cell * uCell) / uCell;
  float a = texture2D(uAtlas, vec2((idx + local.x) / uGlyphCount, local.y)).a;
  vec3 col;
  if (uMono > 0.5) {
    col = uTint * (0.3 + 0.7 * lum);
  } else {
    float m = max(max(rgb.r, rgb.g), rgb.b);
    col = mix(rgb, rgb / max(m, 0.001), 0.6) * (0.35 + 0.65 * lum);
  }
  gl_FragColor = vec4(col * a, 1.);
}`;

  class AsciiRenderer {
    constructor(canvas, opts) {
      this.canvas = canvas;
      // desynchronized = Chromium's low-latency canvas path, which can skip a compositor copy
      const gl = canvas.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: false,
        desynchronized: !!(opts && opts.lowLatency) });
      if (!gl) throw new Error('WebGL unavailable');
      this.gl = gl;
      const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o);
        if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
      const vs = sh(gl.VERTEX_SHADER, VS);
      const link = (fsSrc, names) => {
        const prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fsSrc));
        gl.bindAttribLocation(prog, 0, 'p');
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
        const u = {};
        for (const n of names) u[n] = gl.getUniformLocation(prog, n);
        return { prog, u };
      };
      this.main = link(FS, ['uGrid', 'uAtlas', 'uFlip', 'uGridSize', 'uCell', 'uRes', 'uRampLen', 'uGlyphCount', 'uMono', 'uTint', 'uGain', 'uContrast']);
      this.cells = link(FS_CELLS, ['uSrc', 'uSrcRect', 'uGridSize', 'uCell']);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const mkTex = (filter) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter || gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter || gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return t; };
      this.gridTex = mkTex();
      this.atlasTex = mkTex();
      this.srcTex = mkTex(gl.LINEAR);
      this.cellTex = mkTex();
      this.fbo = gl.createFramebuffer();
      gl.useProgram(this.main.prog);
      gl.uniform1i(this.main.u.uGrid, 0);
      gl.uniform1i(this.main.u.uAtlas, 1);
      gl.useProgram(this.cells.prog);
      gl.uniform1i(this.cells.u.uSrc, 2);
      this.lastKey = null;
    }

    configure(fontPx, charset) {
      const ramp = CHARSETS[charset] || CHARSETS.classic;
      const glyphs = Array.from(ramp + EXTRA_GLYPHS);
      this.rampLen = Array.from(ramp).length;
      this.extraStart = this.rampLen;
      this.extraLen = Array.from(EXTRA_GLYPHS).length;
      const font = `bold ${fontPx}px Consolas, "Cascadia Mono", "DejaVu Sans Mono", "Courier New", monospace`;
      const m = document.createElement('canvas').getContext('2d');
      m.font = font;
      this.cellW = Math.max(3, Math.round(m.measureText('M').width));
      this.cellH = Math.max(5, Math.round(fontPx * 1.18));
      const atlas = document.createElement('canvas');
      atlas.width = this.cellW * glyphs.length;
      atlas.height = this.cellH;
      const a = atlas.getContext('2d');
      a.font = font;
      a.fillStyle = '#fff';
      a.textAlign = 'center';
      a.textBaseline = 'middle';
      glyphs.forEach((g, i) => a.fillText(g, i * this.cellW + this.cellW / 2, this.cellH / 2 + 1));
      this.glyphCount = glyphs.length;
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
      this.resize();
    }

    resize() {
      const c = this.canvas, gl = this.gl;
      this.cols = Math.ceil(c.width / this.cellW);
      this.rows = Math.ceil(c.height / this.cellH);
      this.grid = new Uint8Array(this.cols * this.rows * 4);
      // pass-1 target: one texel per character cell
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.cols, this.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.cellTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.lastKey = null;   // force the next draw
    }

    /* opts.source: a canvas or video sampled on the GPU (no CPU readback);
     * without it the CPU-filled grid is uploaded instead.
     * Returns false when nothing changed and the frame was skipped: the screen
     * simply keeps showing the previous frame, costing no GPU work. */
    draw(opts) {
      const gl = this.gl;
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      const key = [opts.colorMode, opts.gain, opts.contrast, opts.source ? opts.srcRect.join(',') : 'grid',
        this.cols, this.rows, this.cellW, this.glyphCount, this.canvas.width, this.canvas.height].join('|');
      if (opts.source && !opts.upload && key === this.lastKey) return false;
      this.lastKey = key;

      let gridTex = this.gridTex, flip = 0;
      if (opts.source) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
        if (opts.upload) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, opts.source);
        // pass 1: cols x rows cell colors
        const c = this.cells;
        gl.useProgram(c.prog);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
        gl.viewport(0, 0, this.cols, this.rows);
        gl.uniform4fv(c.u.uSrcRect, opts.srcRect);
        gl.uniform2f(c.u.uGridSize, this.cols, this.rows);
        gl.uniform2f(c.u.uCell, this.cellW, this.cellH);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gridTex = this.cellTex; flip = 1;
      } else {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.gridTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.cols, this.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.grid);
      }
      // pass 2: glyphs on screen
      const u = this.main.u;
      gl.useProgram(this.main.prog);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, gridTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);
      gl.uniform1f(u.uFlip, flip);
      gl.uniform2f(u.uGridSize, this.cols, this.rows);
      gl.uniform2f(u.uCell, this.cellW, this.cellH);
      gl.uniform2f(u.uRes, this.canvas.width, this.canvas.height);
      gl.uniform1f(u.uRampLen, this.rampLen);
      gl.uniform1f(u.uGlyphCount, this.glyphCount);
      const tint = TINTS[opts.colorMode];
      gl.uniform1f(u.uMono, tint ? 1 : 0);
      gl.uniform3fv(u.uTint, tint || [1, 1, 1]);
      gl.uniform1f(u.uGain, opts.gain || 1);
      gl.uniform1f(u.uContrast, opts.contrast || 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return true;
    }
  }

  // ------------------------------------------------------------------ helpers
  const rand = (a, b) => a + (b - a) * Math.random();

  /* Scenes that draw with Canvas2D at a modest resolution (~3 px per character
   * cell). The canvas goes straight to the GPU, which averages each cell. */
  class DrawnScene {
    setup(r) {
      this.r = r;
      this.k = 3 / r.cellW;
      this.sw = Math.max(16, Math.round(r.canvas.width * this.k));
      this.sh = Math.max(16, Math.round(r.canvas.height * this.k));
      this.src = document.createElement('canvas');
      this.src.width = this.sw; this.src.height = this.sh;
      this.ctx = this.src.getContext('2d', { willReadFrequently: true });
      this.init();
    }
    init() {}
    get source() { return this.src; }
    srcRect() { return [0, 0, this.r.canvas.width, this.r.canvas.height]; }
    takeUpload() { return true; }
    frame(dt) { this.update(dt); }
  }

  // ------------------------------------------------------------------ Mystify
  /* Like the Windows Mystify: two four-point polygons bounce around; their past
   * positions linger as a fan of lines ("blades") whose colors fade out and
   * drift slowly through the spectrum. */
  class Mystify extends DrawnScene {
    get gain() { return 1.45; }
    init() {
      const S = this.sw, H = this.sh;
      this.step = 0; this.acc = 0;
      this.HIST = 240; this.ECHOES = 34; this.SPACING = 3;
      this.polys = [0, 1].map(() => {
        const v = [];
        for (let i = 0; i < 4; i++) {
          const a = rand(0, Math.PI * 2), sp = rand(0.7, 1.3) * S / 520;
          v.push({ x: rand(0, S), y: rand(0, H), vx: Math.cos(a) * sp, vy: Math.sin(a) * sp });
        }
        return { v, hue: rand(0, 360), target: rand(0, 360), hist: [] };
      });
    }
    tick() {
      const S = this.sw, H = this.sh;
      for (const p of this.polys) {
        for (const v of p.v) {
          v.x += v.vx; v.y += v.vy;
          if (v.x < 0) { v.x = 0; v.vx = Math.abs(v.vx); }
          if (v.x > S) { v.x = S; v.vx = -Math.abs(v.vx); }
          if (v.y < 0) { v.y = 0; v.vy = Math.abs(v.vy); }
          if (v.y > H) { v.y = H; v.vy = -Math.abs(v.vy); }
        }
        // drift toward a target color, pick a new one when close (classic behavior)
        let d = ((p.target - p.hue + 540) % 360) - 180;
        if (Math.abs(d) < 2) { p.target = rand(0, 360); d = 0; }
        p.hue = (p.hue + Math.sign(d) * 0.6 + 360) % 360;
        p.hist.push({ pts: p.v.map(v => [v.x, v.y]), hue: p.hue });
        if (p.hist.length > this.HIST) p.hist.shift();
      }
    }
    update(dt) {
      this.acc += Math.min(dt, 0.1);
      while (this.acc >= 1 / 60) { this.tick(); this.acc -= 1 / 60; }
      const c = this.ctx;
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = '#000';
      c.fillRect(0, 0, this.sw, this.sh);
      c.globalCompositeOperation = 'lighter';
      c.lineJoin = 'round';
      c.lineWidth = 3.6;
      for (const p of this.polys) {
        const n = p.hist.length;
        for (let e = this.ECHOES - 1; e >= 0; e--) {
          const h = p.hist[n - 1 - e * this.SPACING];
          if (!h) continue;
          const f = 1 - e / this.ECHOES;
          c.strokeStyle = `hsla(${h.hue},100%,${e === 0 ? 70 : 55}%,${Math.pow(f, 1.4)})`;
          c.beginPath();
          c.moveTo(h.pts[0][0], h.pts[0][1]);
          for (let i = 1; i < 4; i++) c.lineTo(h.pts[i][0], h.pts[i][1]);
          c.closePath();
          c.stroke();
        }
      }
    }
  }

  // ------------------------------------------------------------------ Starfield
  class Starfield extends DrawnScene {
    get gain() { return 3.2; }
    init() {
      this.stars = Array.from({ length: 800 }, () => this.spawn(true));
    }
    spawn(any) {
      return { x: rand(-1, 1), y: rand(-1, 1), z: any ? rand(0.05, 1) : 1, hue: rand(180, 260) + (Math.random() < 0.15 ? 150 : 0) };
    }
    update(dt) {
      const c = this.ctx, W = this.sw, H = this.sh, cx = W / 2, cy = H / 2, f = Math.max(W, H) * 0.5;
      c.globalCompositeOperation = 'source-over';
      c.fillStyle = 'rgba(0,0,0,0.55)';
      c.fillRect(0, 0, W, H);
      c.globalCompositeOperation = 'lighter';
      c.lineCap = 'round';
      for (let i = 0; i < this.stars.length; i++) {
        const s = this.stars[i];
        const px = cx + s.x / s.z * f, py = cy + s.y / s.z * f;
        s.z -= dt * 0.35;
        if (s.z <= 0.02) { this.stars[i] = this.spawn(false); continue; }
        const nx = cx + s.x / s.z * f, ny = cy + s.y / s.z * f;
        if (nx < -20 || nx > W + 20 || ny < -20 || ny > H + 20) { this.stars[i] = this.spawn(false); continue; }
        const b = Math.min(1, (1 - s.z) * 1.3);
        c.strokeStyle = `hsla(${s.hue},80%,${55 + b * 35}%,${b})`;
        c.lineWidth = 1 + b * 3;
        c.beginPath(); c.moveTo(px, py); c.lineTo(nx, ny); c.stroke();
      }
    }
  }

  // ------------------------------------------------------------------ Video
  /* Plays the pre-converted clip (already scaled down to roughly character-cell
   * resolution on import), so decoding is cheap. Each new frame goes straight
   * to the GPU; glyphs and colors are picked in the shader. */
  class VideoScene {
    constructor(url, fit) { this.url = url; this.fit = fit || 'cover'; }
    get gain() { return 1; }
    setup(r) {
      this.r = r;
      r.grid.fill(0);
      const v = document.createElement('video');
      v.muted = true; v.loop = true; v.playsInline = true; v.autoplay = true;
      v.src = this.url;
      v.play().catch(() => {});
      this.video = v;
      this.fresh = false;
      const onFrame = () => { this.fresh = true; if (this.video === v) v.requestVideoFrameCallback(onFrame); };
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(onFrame);
      else this.fresh = true;
    }
    /* Once a frame has been shown, keep using the video texture even while the
     * video briefly has no frame ready (e.g. seeking back to the start on loop):
     * the GPU still holds the last frame, so it stays on screen instead of black. */
    get source() {
      const v = this.video;
      if (!v) return null;
      if (v.readyState >= 2 && v.videoWidth) { this.hasFrame = true; this.vw = v.videoWidth; this.vh = v.videoHeight; }
      return this.hasFrame ? v : null;
    }
    takeUpload() {
      const v = this.video;
      if (!v || v.readyState < 2) return false;          // nothing new to upload: keep the last frame
      const f = this.fresh || !v.requestVideoFrameCallback; this.fresh = false; return f;
    }
    srcRect() {
      const W = this.r.canvas.width, H = this.r.canvas.height;
      const vr = this.vw / this.vh, sr = W / H;
      let w, h;
      if ((this.fit === 'cover') === (vr > sr)) { h = H; w = H * vr; } else { w = W; h = W / vr; }
      return [(W - w) / 2, (H - h) / 2, w, h];
    }
    frame() {}
    destroy() { const v = this.video; this.video = null; if (v) { v.pause(); v.removeAttribute('src'); v.load(); } }
  }

  // ------------------------------------------------------------------ direct scenes
  class DirectScene {
    setup(r) { this.r = r; this.init(); }
    init() {}
    get gain() { return 1; }
  }

  class Plasma extends DirectScene {
    init() { this.t = rand(0, 100); }
    frame(dt) {
      this.t += dt * 0.6;
      const { cols, rows, grid, cellW, cellH } = this.r, t = this.t;
      const asp = cellH / cellW;
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const u = x / 18, v = y * asp / 18;
        let s = Math.sin(u + t) + Math.sin((v + t) * 0.7) + Math.sin((u + v + t) * 0.5)
              + Math.sin(Math.sqrt((u - 6 + Math.sin(t * 0.3) * 5) ** 2 + (v - 4 + Math.cos(t * 0.4) * 4) ** 2) + t);
        s = (s + 4) / 8;
        const i = (y * cols + x) * 4;
        const hue = s * 6.283 * 1.5 + t * 0.4;
        const b = 0.15 + 0.85 * (0.5 + 0.5 * Math.sin(s * 9.4 - t * 2));
        grid[i]     = 255 * b * (0.5 + 0.5 * Math.sin(hue));
        grid[i + 1] = 255 * b * (0.5 + 0.5 * Math.sin(hue + 2.094));
        grid[i + 2] = 255 * b * (0.5 + 0.5 * Math.sin(hue + 4.188));
        grid[i + 3] = 255;
      }
    }
  }

  class Fire extends DirectScene {
    init() {
      const { cols, rows } = this.r;
      this.heat = new Float32Array(cols * (rows + 2));
      this.acc = 0;
    }
    step() {
      const { cols, rows } = this.r, h = this.heat, R = rows + 2;
      for (let x = 0; x < cols; x++) h[(R - 1) * cols + x] = Math.random() < 0.6 ? rand(0.75, 1) : rand(0, 0.3);
      for (let y = 0; y < R - 1; y++) for (let x = 0; x < cols; x++) {
        const b = (y + 1) * cols, xl = Math.max(0, x - 1), xr = Math.min(cols - 1, x + 1);
        const b2 = Math.min(R - 1, y + 2) * cols;
        const avg = (h[b + xl] + h[b + x] + h[b + xr] + h[b2 + x]) / 4.0;
        const drift = Math.random() < 0.5 ? 0 : (Math.random() < 0.5 ? -1 : 1);
        const tx = Math.min(cols - 1, Math.max(0, x + drift));
        h[y * cols + tx] = Math.max(0, avg - rand(0.0, 0.055) * (24 / rows) * 0.95);
      }
    }
    frame(dt) {
      this.acc += Math.min(dt, 0.1);
      while (this.acc > 1 / 30) { this.step(); this.acc -= 1 / 30; }
      const { cols, rows, grid } = this.r, h = this.heat;
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const v = Math.min(1, h[(y + 2) * cols + x] * 1.25), i = (y * cols + x) * 4;
        grid[i]     = 255 * Math.min(1, v * 2.2);
        grid[i + 1] = 255 * Math.max(0, Math.min(1, v * 2.2 - 0.7));
        grid[i + 2] = 255 * Math.max(0, Math.min(1, v * 3 - 2.2));
        grid[i + 3] = 255;
      }
    }
  }

  class Rain extends DirectScene {
    init() {
      const { cols, rows } = this.r;
      this.bright = new Float32Array(cols * rows);
      this.glyph = new Uint8Array(cols * rows).map(() => Math.floor(Math.random() * 255));
      this.drops = Array.from({ length: cols }, () => this.drop(true));
    }
    drop(any) {
      return { y: any ? rand(-this.r.rows * 1.5, this.r.rows) : rand(-this.r.rows * 1.2, 0), speed: rand(8, 28), last: -1 };
    }
    frame(dt) {
      const { cols, rows, grid, extraStart, extraLen } = this.r;
      dt = Math.min(dt, 0.1);
      const decay = Math.pow(0.12, dt);
      for (let i = 0; i < this.bright.length; i++) {
        this.bright[i] *= decay;
        if (Math.random() < dt * 0.8) this.glyph[i] = Math.floor(Math.random() * 255);
      }
      for (let x = 0; x < cols; x++) {
        const d = this.drops[x];
        d.y += d.speed * dt;
        const yi = Math.floor(d.y);
        for (let y = Math.max(0, d.last + 1); y <= yi && y < rows; y++) {
          if (y < 0) continue;
          const k = y * cols + x;
          this.bright[k] = 1.6;
          this.glyph[k] = Math.floor(Math.random() * 255);
        }
        d.last = yi;
        if (d.y > rows + 25) this.drops[x] = this.drop(false);
      }
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const k = y * cols + x, i = k * 4, b = this.bright[k];
        if (b < 0.04) { grid[i] = grid[i + 1] = grid[i + 2] = 0; grid[i + 3] = 0; continue; }
        const head = b > 1.2;
        const v = Math.min(1, b);
        grid[i]     = head ? 210 : 30 * v;
        grid[i + 1] = head ? 255 : 255 * v;
        grid[i + 2] = head ? 210 : 70 * v;
        grid[i + 3] = extraStart + (this.glyph[k] % extraLen);
      }
    }
  }

  const PROCEDURAL = {
    mystify: () => new Mystify(),
    rain: () => new Rain(),
    plasma: () => new Plasma(),
    starfield: () => new Starfield(),
    fire: () => new Fire(),
  };
  const MODE_NAMES = {
    video: 'Video', mystify: 'Mystify', rain: 'Digital rain', plasma: 'Plasma',
    starfield: 'Starfield', fire: 'Fire', shuffle: 'Shuffle procedurals',
  };

  // ------------------------------------------------------------------ per-video / per-mode looks
  /* Look settings live in settings.profiles, keyed 'video:<file>' or 'mode:<name>'.
   * Anything a profile doesn't set falls back to the top-level settings. */
  const LOOK_KEYS = ['colorMode', 'charset', 'fontSize', 'contrast', 'videoFit', 'fps'];
  const AsciiLook = {
    KEYS: LOOK_KEYS,
    key(s, mode) {
      const m = mode || s.mode;
      return m === 'video' ? (s.activeVideo ? 'video:' + s.activeVideo : 'mode:mystify') : 'mode:' + m;
    },
    resolve(s, key) {
      const p = (s.profiles || {})[key] || {}, out = {};
      for (const k of LOOK_KEYS) out[k] = p[k] !== undefined ? p[k] : s[k];
      return out;
    },
  };

  // ------------------------------------------------------------------ AsciiSaver
  class AsciiSaver {
    /* settings: { mode, colorMode, charset, fontSize, contrast, videoUrl, videoFit, shuffleMinutes } */
    constructor(canvas, settings) {
      this.canvas = canvas;
      this.r = new AsciiRenderer(canvas, { lowLatency: settings && settings.lowLatencyCanvas });
      this.settings = {};
      this.running = false;
      this._loop = this._loop.bind(this);
      this.apply(settings);
    }
    apply(s) {
      const old = this.settings;
      this.settings = Object.assign({}, s);
      const sizeChanged = this._syncSize();
      if (!this.scene || sizeChanged || old.mode !== s.mode || old.videoUrl !== s.videoUrl || old.activeVideo !== s.activeVideo) {
        this._newScene(sizeChanged);
        return;
      }
      // same scene: pick up look changes (in shuffle, the mode on screen keeps its own look)
      const prevFit = this.look.videoFit;
      const reconfigured = this._applyLook(false);
      if (reconfigured || (this.currentMode === 'video' && prevFit !== this.look.videoFit)) this._buildScene();
    }
    /* Resolve the look for the mode on screen; returns true if the glyph grid had to be rebuilt. */
    _applyLook(force) {
      const look = AsciiLook.resolve(this.settings, AsciiLook.key(this.settings, this.currentMode));
      const old = this.look || {};
      this.look = look;
      if (force || old.fontSize !== look.fontSize || old.charset !== look.charset) {
        this.r.configure(Math.max(4, Math.round(look.fontSize * this._scale())), look.charset);
        return true;
      }
      return false;
    }
    /* Backing-store scale: device pixels x renderScale (0.5 = half resolution,
     * scaled back up with sharp "chunky" pixels). */
    _scale() { return (window.devicePixelRatio || 1) * (Number(this.settings.renderScale) || 1); }
    _syncSize() {
      const k = this._scale();
      this.canvas.style.imageRendering = k < (window.devicePixelRatio || 1) ? 'pixelated' : '';
      const w = Math.max(1, Math.round(this.canvas.clientWidth * k));
      const h = Math.max(1, Math.round(this.canvas.clientHeight * k));
      if (w === this.canvas.width && h === this.canvas.height) return false;
      this.canvas.width = w; this.canvas.height = h;
      return true;
    }
    _pickMode() {
      const m = this.settings.mode;
      if (m === 'shuffle') {
        const keys = Object.keys(PROCEDURAL).filter(k => k !== this.currentMode);
        return keys[Math.floor(Math.random() * keys.length)];
      }
      if (m === 'video' && !this.settings.videoUrl) return 'mystify';
      return m;
    }
    _newScene(forceConfig) {
      this.currentMode = this._pickMode();
      this._applyLook(forceConfig || !this.look);
      this._buildScene();
      this.sceneStart = performance.now();
    }
    _buildScene() {
      if (this.scene && this.scene.destroy) this.scene.destroy();
      this.scene = this.currentMode === 'video'
        ? new VideoScene(this.settings.videoUrl, this.look.videoFit)
        : (PROCEDURAL[this.currentMode] || PROCEDURAL.mystify)();
      this.scene.setup(this.r);
    }
    start() { if (!this.running) { this.running = true; this.last = performance.now(); requestAnimationFrame(this._loop); } }
    stop() { this.running = false; if (this.scene && this.scene.destroy) this.scene.destroy(); }
    pause(p) { this.paused = p; if (this.scene && this.scene.video) p ? this.scene.video.pause() : this.scene.video.play().catch(() => {}); }
    _loop(now) {
      if (!this.running) return;
      requestAnimationFrame(this._loop);
      // Cap the frame rate (monitors may refresh at 144 Hz+; 30 fps is plenty for ASCII).
      const fps = (this.look && this.look.fps) || 30;
      if (this.paused || now - this.last < 1000 / fps - 3) return;
      const dt = Math.min(0.25, (now - this.last) / 1000);
      this.last = now;
      if (this._syncSize()) { this.r.resize(); this._buildScene(); }
      const s = this.settings;
      if (s.mode === 'shuffle' && now - this.sceneStart > (s.shuffleMinutes || 2) * 60000) this._newScene();
      this.scene.frame(dt);
      const source = this.scene.source || null;
      this.r.draw({
        colorMode: this.look.colorMode,
        gain: this.scene.gain,
        contrast: this.currentMode === 'video' ? (this.look.contrast || 1) : 1,
        source,
        srcRect: source ? this.scene.srcRect() : null,
        upload: source ? this.scene.takeUpload() : false,
      });
    }
  }

  global.AsciiSaver = AsciiSaver;
  global.AsciiLook = AsciiLook;
  global.ASCII_MODE_NAMES = MODE_NAMES;
  global.AsciiRenderer = AsciiRenderer;
  global.ASCII_CHARSETS = CHARSETS;
  global.ASCII_TINTS = TINTS;
})(window);
