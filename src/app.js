/* Media to ASCII - renderer page.
 * Uses the screensaver's AsciiRenderer (src/engine.js) in its CPU-grid mode:
 *   1. the picture / current video frame is averaged down to one pixel per character cell
 *   2. the renderer turns that grid into glyphs + colors on the GPU
 * Video export runs the same renderer on frames decoded by ffmpeg in the main process. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = window.m2a;

  const LOOK = { charset: 'classic', colorMode: 'color', cols: 160, fontSize: 12, gain: 1, contrast: 1.15 };
  const DEFAULTS = Object.assign({}, LOOK, { format: 'mp4', fps: 'source', audio: true, sound: false });
  const MAX_PX = 8192;                       // longest output side
  let S = load();
  function load() { try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('m2a') || '{}')); } catch { return Object.assign({}, DEFAULTS); } }
  function save() { try { localStorage.setItem('m2a', JSON.stringify(S)); } catch {} }

  const canvas = $('out');
  const R = new AsciiRenderer(canvas);
  const gridCanvas = document.createElement('canvas');
  const gctx = gridCanvas.getContext('2d', { willReadFrequently: true });
  let exportR = null;                        // second renderer for video export (keeps the preview intact)

  let media = null;                          // { kind, el, w, h, info }
  let dirty = false, layoutKey = '', limited = false, busy = false, openSeq = 0;

  // ------------------------------------------------------------------ sizing
  /* Configure a renderer for the current look and source aspect. Rows follow from the
   * columns, the picture's aspect and the glyph cell's aspect, so nothing gets stretched. */
  function fit(r, w, h) {
    r.configure(S.fontSize, S.charset);
    let cols = S.cols;
    let rows = Math.max(1, Math.round(cols * (h / w) * (r.cellW / r.cellH)));
    const k = Math.min(1, MAX_PX / (cols * r.cellW), MAX_PX / (rows * r.cellH));
    limited = k < 1;
    if (limited) { cols = Math.max(4, Math.floor(cols * k)); rows = Math.max(1, Math.round(cols * (h / w) * (r.cellW / r.cellH))); }
    r.canvas.width = cols * r.cellW;
    r.canvas.height = rows * r.cellH;
    r.resize();
  }
  function layout() {
    const key = [S.fontSize, S.charset, S.cols, media.w, media.h].join('|');
    if (key === layoutKey) return;
    layoutKey = key;
    fit(R, media.w, media.h);
    gridCanvas.width = R.cols; gridCanvas.height = R.rows;
    updateHint();
    place();
  }
  /* Scale the output canvas to fit the preview pane (letterboxed, centered). */
  function place() {
    if (!media) return;
    const pane = $('preview'), W = pane.clientWidth, H = pane.clientHeight - (media.kind === 'video' ? 44 : 0);
    const k = Math.min(W / canvas.width, H / canvas.height);
    const w = Math.round(canvas.width * k), h = Math.round(canvas.height * k);
    Object.assign(canvas.style, { width: w + 'px', height: h + 'px', left: Math.round((W - w) / 2) + 'px', top: Math.round((H - h) / 2) + 'px' });
  }
  new ResizeObserver(place).observe($('preview'));
  function updateHint() {
    if (!media) { $('sizeHint').textContent = ''; return; }
    $('sizeHint').textContent = `${R.cols} × ${R.rows} characters → ${canvas.width} × ${canvas.height} px` + (limited ? '  (capped at 8192 px)' : '');
  }

  // ------------------------------------------------------------------ rendering
  function sampleGrid() {
    gctx.globalCompositeOperation = 'source-over';
    gctx.fillStyle = '#000';
    gctx.fillRect(0, 0, R.cols, R.rows);
    gctx.imageSmoothingEnabled = true;
    gctx.imageSmoothingQuality = 'high';
    gctx.drawImage(media.src || media.el, 0, 0, R.cols, R.rows);
    const g = R.grid;
    g.set(gctx.getImageData(0, 0, R.cols, R.rows).data);
    for (let i = 3; i < g.length; i += 4) g[i] = 255;   // alpha 255 = "pick glyph by brightness"
  }
  const drawOpts = () => ({ colorMode: S.colorMode, gain: S.gain, contrast: S.contrast });
  function renderNow() { layout(); sampleGrid(); R.draw(drawOpts()); }

  /* Big photos: halve repeatedly first so the final downscale averages every pixel. */
  function prescale(img, targetW) {
    let w = img.naturalWidth, h = img.naturalHeight, src = img;
    while (w > targetW * 4) {
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w / 2)); c.height = Math.max(1, Math.round(h / 2));
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high';
      x.drawImage(src, 0, 0, c.width, c.height);
      src = c; w = c.width; h = c.height;
    }
    return src === img ? null : src;
  }

  function tick() {
    requestAnimationFrame(tick);
    if (!media) return;
    if (media.kind === 'video') updatePlayer();
    if (!dirty || busy) return;
    dirty = false;
    if (media.kind === 'image' && media.preKey !== S.cols) { media.preKey = S.cols; media.src = prescale(media.el, S.cols * 2); }
    renderNow();
  }
  requestAnimationFrame(tick);

  // ------------------------------------------------------------------ text / html
  function lum(g, i) {
    let l = (0.299 * g[i] + 0.587 * g[i + 1] + 0.114 * g[i + 2]) / 255 * S.gain;
    l = (l - 0.5) * S.contrast + 0.5;
    return l < 0 ? 0 : l > 1 ? 1 : l;
  }
  function gridText() {
    renderNow();
    const ramp = Array.from(ASCII_CHARSETS[S.charset] || ASCII_CHARSETS.classic), n = ramp.length, g = R.grid;
    const lines = [];
    for (let y = 0; y < R.rows; y++) {
      let s = '';
      for (let x = 0; x < R.cols; x++) s += ramp[Math.floor(lum(g, (y * R.cols + x) * 4) * (n - 1) + 0.5)];
      lines.push(s.replace(/\s+$/, ''));
    }
    return lines.join('\r\n') + '\r\n';
  }
  function cellColor(g, i, l) {
    const tint = ASCII_TINTS[S.colorMode];
    let r, gg, b;
    if (tint) { const k = 0.3 + 0.7 * l; r = tint[0] * k; gg = tint[1] * k; b = tint[2] * k; }
    else {
      const c = [g[i] / 255, g[i + 1] / 255, g[i + 2] / 255], m = Math.max(c[0], c[1], c[2], 0.001), k = 0.35 + 0.65 * l;
      [r, gg, b] = c.map(v => (v + (v / m - v) * 0.6) * k);
    }
    const h = (v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
    return '#' + h(r) + h(gg) + h(b);
  }
  function gridHtml(title) {
    renderNow();
    const ramp = Array.from(ASCII_CHARSETS[S.charset] || ASCII_CHARSETS.classic), n = ramp.length, g = R.grid;
    const esc = (c) => c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '&' ? '&amp;' : c;
    let body = '';
    for (let y = 0; y < R.rows; y++) {
      let run = '', runCol = null;
      const flush = () => { if (run) body += runCol ? `<b style="color:${runCol}">${run}</b>` : run; run = ''; };
      for (let x = 0; x < R.cols; x++) {
        const i = (y * R.cols + x) * 4, l = lum(g, i), ch = ramp[Math.floor(l * (n - 1) + 0.5)];
        const col = ch === ' ' ? runCol : cellColor(g, i, l);
        if (col !== runCol) { flush(); runCol = col; }
        run += esc(ch);
      }
      flush();
      body += '\n';
    }
    const fs = S.fontSize, lh = Math.max(5, Math.round(fs * 1.18));
    return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${title.replace(/</g, '&lt;')}</title>\n<style>
html,body{margin:0;background:#000}
pre{margin:16px;font:bold ${fs}px/${lh}px Consolas,"Cascadia Mono","DejaVu Sans Mono","Courier New",monospace;letter-spacing:0}
pre b{font-weight:bold}
</style></head><body><pre>${body}</pre></body></html>\n`;
  }

  // ------------------------------------------------------------------ opening files
  function setStatus(html) { $('status').innerHTML = html; }
  const escHtml = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtTime = (t) => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60); return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`; };
  const fmtBytes = (b) => b > 1 << 30 ? (b / (1 << 30)).toFixed(2) + ' GB' : b > 1 << 20 ? (b / (1 << 20)).toFixed(1) + ' MB' : Math.ceil(b / 1024) + ' KB';
  function msg(text, cls, revealPath) {
    const m = $('msg'); m.className = 'hint ' + (cls || ''); m.textContent = text;
    if (revealPath) { const a = document.createElement('a'); a.textContent = 'show in folder'; a.onclick = () => api.reveal(revealPath); m.append('  ', a); }
  }

  function loadImage(url) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('cannot display')); i.src = url; });
  }
  function loadVideo(url) {
    return new Promise((res, rej) => {
      const v = document.createElement('video');
      v.muted = !S.sound; v.loop = true; v.playsInline = true; v.preload = 'auto';
      const t = setTimeout(() => rej(new Error('timeout')), 6000);
      v.onloadeddata = () => { clearTimeout(t); v.videoWidth ? res(v) : rej(new Error('no picture')); };
      v.onerror = () => { clearTimeout(t); rej(new Error('cannot play')); };
      v.src = url;
    });
  }
  function dropMedia() {
    if (media && media.el.tagName === 'VIDEO') { media.el.pause(); media.el.removeAttribute('src'); media.el.load(); }
    media = null;
  }

  async function open(info) {
    if (busy) return;
    const seq = ++openSeq;
    dropMedia();
    layoutKey = '';
    $('empty').classList.add('hidden');
    msg('');
    setStatus(`opening <b>${escHtml(info.name)}</b>…`);
    let el;
    try {
      el = info.kind === 'image' ? await loadImage(info.url) : await loadVideo(info.url);
    } catch {
      // Chromium can't show this one directly: make a preview copy with ffmpeg (export still uses the original)
      showBusy(info.kind === 'video' ? 'Preparing preview…' : 'Decoding image…', null);
      try {
        const url = await api.makeProxy(info.path, info.kind);
        el = info.kind === 'image' ? await loadImage(url) : await loadVideo(url);
      } catch (e) {
        hideBusy();
        if (seq === openSeq) { setStatus('no file'); msg('Could not open: ' + (e.message || e), 'err'); if (!media) $('empty').classList.remove('hidden'); }
        return;
      }
      hideBusy();
    }
    if (seq !== openSeq) return;
    const isVid = info.kind === 'video';
    media = { kind: info.kind, el, info, w: isVid ? el.videoWidth : el.naturalWidth, h: isVid ? el.videoHeight : el.naturalHeight };
    if (isVid) {
      const kick = () => { dirty = true; if (media && media.el === el && el.requestVideoFrameCallback) el.requestVideoFrameCallback(kick); };
      if (el.requestVideoFrameCallback) el.requestVideoFrameCallback(kick);
      el.addEventListener('seeked', () => { dirty = true; });
      el.addEventListener('timeupdate', () => { if (!el.requestVideoFrameCallback) dirty = true; });
      el.play().catch(() => {});
      $('rangeStart').value = ''; $('rangeEnd').value = '';
    }
    $('fileBox').classList.remove('hidden');
    $('fileName').textContent = info.name;
    $('fileInfo').textContent = [`${media.w}×${media.h}`, isVid ? fmtTime(info.duration) : null, isVid ? `${+info.fps.toFixed(2)} fps` : null,
      isVid ? (info.hasAudio ? 'audio' : 'no audio') : null, fmtBytes(info.bytes)].filter(Boolean).join(' · ');
    setStatus(`<b>${escHtml(info.name)}</b>`);
    document.body.dataset.kind = info.kind;
    $('preview').classList.toggle('still', !isVid);
    $('player').classList.toggle('hidden', !isVid);
    place();
    $('videoOpts').classList.toggle('hidden', !isVid);
    $('imageActions').classList.toggle('hidden', isVid);
    $('videoActions').classList.toggle('hidden', !isVid);
    $('audioRow').classList.toggle('locked', !info.hasAudio);
    dirty = true;
  }
  async function openPath(fileOrPath) {
    try { open(await api.describe(fileOrPath)); }
    catch (e) { msg('Could not open: ' + String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err'); }
  }
  api.onOpenFile(open);
  api.onOpenError((m) => msg('Could not open: ' + m, 'err'));

  // ------------------------------------------------------------------ player
  function updatePlayer() {
    const v = media.el, d = v.duration || media.info.duration || 0;
    if (!seeking) $('seek').value = d ? Math.round(v.currentTime / d * 1000) : 0;
    $('time').textContent = `${fmtTime(v.currentTime)} / ${fmtTime(d)}`;
    $('play').textContent = v.paused ? '▶' : '❚❚';
  }
  let seeking = false;
  $('seek').addEventListener('input', () => {
    if (!media || media.kind !== 'video') return;
    seeking = true;
    const v = media.el; v.currentTime = $('seek').value / 1000 * (v.duration || 0);
  });
  $('seek').addEventListener('change', () => { seeking = false; });
  function togglePlay() { if (media && media.kind === 'video') { const v = media.el; v.paused ? v.play().catch(() => {}) : v.pause(); } }
  $('play').onclick = togglePlay;
  function syncMute() { $('mute').textContent = S.sound ? '♪ on' : '♪ off'; if (media && media.kind === 'video') media.el.muted = !S.sound; }
  $('mute').onclick = () => { S.sound = !S.sound; save(); syncMute(); };

  // ------------------------------------------------------------------ controls
  function syncControls() {
    document.querySelectorAll('.seg').forEach(seg => seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', String(S[seg.dataset.key]) === b.dataset.val)));
    for (const k of ['cols', 'fontSize', 'gain', 'contrast']) $(k).value = S[k];
    $('colsVal').textContent = S.cols;
    $('fontVal').textContent = S.fontSize + ' px';
    $('gainVal').textContent = (+S.gain).toFixed(2);
    $('contrastVal').textContent = (+S.contrast).toFixed(2);
    $('audio').checked = !!S.audio;
    $('audioRow').style.display = S.format === 'gif' ? 'none' : '';
    syncMute();
  }
  document.querySelectorAll('.seg').forEach(seg => seg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S[seg.dataset.key] = b.dataset.val; save(); syncControls(); dirty = true;
  }));
  for (const k of ['cols', 'fontSize', 'gain', 'contrast']) $(k).addEventListener('input', () => { S[k] = +$(k).value; save(); syncControls(); dirty = true; });
  $('audio').addEventListener('change', () => { S.audio = $('audio').checked; save(); });
  $('resetLook').onclick = () => { Object.assign(S, LOOK); save(); syncControls(); dirty = true; };
  syncControls();

  // range (trim) fields: accept "90", "1:30", "1:02:03.5"
  function parseTime(s) {
    s = String(s || '').trim(); if (!s) return 0;
    if (!/^\d+(:\d+){0,2}(\.\d+)?$/.test(s)) return NaN;
    return s.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0);
  }
  for (const id of ['rangeStart', 'rangeEnd']) $(id).addEventListener('input', () => $(id).classList.toggle('bad', isNaN(parseTime($(id).value))));
  $('markIn').onclick = () => { if (media && media.kind === 'video') { $('rangeStart').value = fmtTime(media.el.currentTime) + '.' + String(Math.floor(media.el.currentTime % 1 * 10)); $('rangeStart').classList.remove('bad'); } };
  $('markOut').onclick = () => { if (media && media.kind === 'video') { $('rangeEnd').value = fmtTime(media.el.currentTime) + '.' + String(Math.floor(media.el.currentTime % 1 * 10)); $('rangeEnd').classList.remove('bad'); } };

  $('browse').onclick = async () => { try { const i = await api.openDialog(); if (i) open(i); } catch (e) { msg('Could not open: ' + e.message, 'err'); } };

  // drag and drop anywhere
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); if (++dragDepth === 1 && !busy) $('dropHint').classList.remove('hidden'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropHint').classList.add('hidden'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; $('dropHint').classList.add('hidden');
    const f = e.dataTransfer.files[0];
    if (f && !busy) openPath(f);
  });

  // ------------------------------------------------------------------ export
  const stem = () => media.info.name.replace(/\.[^.]+$/, '');
  const frameTag = () => media.kind === 'video' ? '.' + fmtTime(media.el.currentTime).replace(/:/g, '-') : '';
  const dataUrlBytes = (u) => { const b = atob(u.slice(u.indexOf(',') + 1)), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; };
  const cleanErr = (e) => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  async function saveAs(kind, makeData) {
    const p = await api.chooseSave(stem() + frameTag() + '.ascii.' + kind, kind);
    if (!p) return;
    try {
      const r = await api.writeFile(p, makeData());
      msg(`Saved ${r.path} (${fmtBytes(r.bytes)})`, 'ok', r.path);
    } catch (e) { msg('Save failed: ' + cleanErr(e), 'err'); }
  }

  const actions = {
    png: () => saveAs('png', () => { renderNow(); return dataUrlBytes(canvas.toDataURL('image/png')); }),  // read in the same task as the draw
    txt: () => saveAs('txt', gridText),
    html: () => saveAs('html', () => gridHtml(media.info.name)),
    copy: async () => { try { await navigator.clipboard.writeText(gridText()); msg(`Copied ${R.cols} × ${R.rows} characters to the clipboard`, 'ok'); } catch (e) { msg('Copy failed: ' + e.message, 'err'); } },
    video: exportVideo,
  };
  document.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => { if (media && !busy) actions[b.dataset.act](); }));

  let cancelled = false;
  function showBusy(text, frac) {
    busy = true;
    $('busy').classList.remove('hidden');
    $('busyText').textContent = text;
    $('busyBar').style.width = frac == null ? '0' : Math.round(frac * 100) + '%';
  }
  function hideBusy() { busy = false; $('busy').classList.add('hidden'); dirty = true; }
  api.onProxyProgress((p) => { $('busyBar').style.width = p + '%'; $('busyText').textContent = `Preparing preview… ${p}%`; });
  $('busyCancel').onclick = () => { cancelled = true; $('busyText').textContent = 'Cancelling…'; };

  async function exportVideo() {
    const info = media.info, kind = S.format;
    let start = parseTime($('rangeStart').value), end = parseTime($('rangeEnd').value);
    if (isNaN(start) || isNaN(end)) { msg('Range: use seconds or m:ss (e.g. 1:30)', 'err'); return; }
    if (end && end <= start) { msg('Range: end must be after start', 'err'); return; }
    const out = await api.chooseSave(stem() + '.ascii.' + kind, kind);
    if (!out) return;
    media.el.pause();
    if (!exportR) exportR = new AsciiRenderer(document.createElement('canvas'));
    const er = exportR;
    fit(er, media.w, media.h);
    const W = er.canvas.width, H = er.canvas.height;
    let fps = S.fps === 'source' ? Math.min(60, Math.round((info.fps || 30) * 1000) / 1000) : +S.fps;
    if (kind === 'gif') fps = Math.min(fps, 50);
    const span = (end || info.duration) - start;
    const expected = Math.max(1, Math.ceil(span * fps));
    cancelled = false;
    showBusy('Starting…', 0);
    const t0 = performance.now();
    let n = 0, pending = null;
    try {
      await api.exportStart({ src: info.path, out, cols: er.cols, rows: er.rows, width: W, height: H, fps, start, end,
        audio: kind === 'mp4' && S.audio && info.hasAudio });
      const gl = er.gl, px = new Uint8Array(W * H * 4), opts = drawOpts();
      for (;;) {
        if (cancelled) break;
        const f = await api.exportNext();
        if (!f) break;
        er.grid.set(f);
        er.draw(opts);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);   // same task as the draw
        if (pending) await pending;
        pending = api.exportWrite(px);                              // the bytes are copied when sent
        n++;
        if (n % 3 === 0) {
          const el = (performance.now() - t0) / 1000, rate = n / el, left = Math.max(0, expected - n) / rate;
          showBusy(`Rendering frame ${n} / ~${expected}  ·  ${rate.toFixed(1)} fps  ·  ${fmtTime(left)} left`, Math.min(0.99, n / expected));
        }
      }
      if (pending) await pending;
      if (cancelled) { await api.exportCancel(); hideBusy(); msg('Export cancelled', ''); return; }
      if (!n) { await api.exportCancel(); throw new Error('no frames could be decoded from this video'); }
      showBusy(kind === 'gif' ? 'Building GIF palette and writing…' : 'Finishing…', 1);
      const r = await api.exportFinish();
      hideBusy();
      msg(`Saved ${r.path} (${n} frames, ${fmtBytes(r.bytes)}, ${fmtTime((performance.now() - t0) / 1000)})`, 'ok', r.path);
    } catch (e) {
      await api.exportCancel().catch(() => {});
      hideBusy();
      msg('Export failed: ' + cleanErr(e), 'err');
    }
  }

  // ------------------------------------------------------------------ keys
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' && e.target.type === 'text') return;
    if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); if (!busy) $('browse').click(); }
    else if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); if (media && !busy) (media.kind === 'video' ? actions.video : actions.png)(); }
    else if (e.key === ' ' && media && media.kind === 'video') { e.preventDefault(); togglePlay(); }
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && media && media.kind === 'video' && e.target.type !== 'range') {
      media.el.currentTime = Math.max(0, media.el.currentTime + (e.key === 'ArrowLeft' ? -5 : 5));
    }
  });

  window.__m2a = { open, openPath, actions, gridText, gridHtml, get media() { return media; }, get S() { return S; }, R };   // test hook
})();
