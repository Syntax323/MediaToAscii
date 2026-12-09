// Media to ASCII - main process: window, file dialogs, ffmpeg (probe, preview proxies, video export).
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

// Bundled ffmpeg (inside the packaged app it lives in app.asar.unpacked), same as ASCII Saver.
function ffmpegPath() {
  if (process.env.M2A_FFMPEG) return process.env.M2A_FFMPEG;
  try { return require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked'); } catch { return 'ffmpeg'; }
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'jfif', 'webp', 'bmp', 'avif', 'ico', 'tif', 'tiff', 'tga', 'heic', 'heif', 'jxl']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', 'mts', 'm2ts', '3gp', 'ogv', 'gif', 'apng']);
const tmpDir = () => path.join(app.getPath('temp'), 'media-to-ascii-' + process.pid);
let win = null;

// ------------------------------------------------------------------ ffmpeg helpers
function run(args, onStdout) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), ['-hide_banner', ...args], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-20000); });
    if (onStdout) p.stdout.on('data', onStdout);
    p.on('error', reject);
    p.on('close', code => resolve({ code, err }));
  });
}

/* ffmpeg -i with no output prints stream info and exits 1; that's all we need. */
async function probe(file) {
  const { err } = await run(['-i', file]);
  const info = { duration: 0, fps: 0, hasAudio: /Stream #.*Audio:/.test(err), hasVideo: /Stream #.*Video:/.test(err), frames: 0 };
  const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
  if (d) info.duration = (+d[1]) * 3600 + (+d[2]) * 60 + (+d[3]);
  const v = /Stream #.*Video:.*/.exec(err);
  if (v) {
    const f = /([\d.]+) fps/.exec(v[0]) || /([\d.]+) tbr/.exec(v[0]);
    if (f) info.fps = +f[1];
    const s = /, (\d{2,5})x(\d{2,5})/.exec(v[0]);
    if (s) { info.width = +s[1]; info.height = +s[2]; }
  }
  if (!info.hasVideo) throw new Error(/Invalid data|could not find codec|No such file/i.exec(err) ? 'Not an image or video ffmpeg can read' : (err.trim().split('\n').pop() || 'Unreadable file'));
  return info;
}

async function describe(file) {
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw new Error('Not a file');
  const ext = path.extname(file).slice(1).toLowerCase();
  const info = await probe(file);
  let kind;
  if (ext === 'gif' || ext === 'apng') kind = info.duration > 0.1 ? 'video' : 'image';   // animated or not
  else if (IMAGE_EXT.has(ext)) kind = 'image';
  else if (VIDEO_EXT.has(ext)) kind = 'video';
  else kind = info.duration > 0.1 ? 'video' : 'image';
  if (ext === 'gif' && kind === 'video') info.fps = Math.min(info.fps || 10, 50);
  return { path: file, url: pathToFileURL(file).href, name: path.basename(file), ext, kind, bytes: st.size,
    duration: info.duration, fps: info.fps || 30, hasAudio: info.hasAudio, width: info.width, height: info.height };
}

/* For files Chromium can't show by itself (HEIC/TIFF images, MKV/AVI/animated GIF video...),
 * make a light preview copy. Export always reads the original. */
const proxies = new Map();
async function makeProxy(file, kind) {
  if (proxies.has(file)) return proxies.get(file);
  fs.mkdirSync(tmpDir(), { recursive: true });
  const out = path.join(tmpDir(), `preview-${proxies.size}.${kind === 'image' ? 'png' : 'mp4'}`);
  const args = kind === 'image'
    ? ['-y', '-i', file, '-frames:v', '1', out]
    : ['-y', '-i', file, '-sn', '-dn', '-vf', "scale='min(960,iw)':-2:flags=area,format=yuv420p", '-fpsmax', '30',
       '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-progress', 'pipe:1', out];
  let duration = 0;
  const { code, err } = await run(args, (d) => {
    const m = /out_time_us=(\d+)/.exec(d.toString());
    if (m && win) win.webContents.send('proxy-progress', duration ? Math.min(99, Math.round(m[1] / 1e6 / duration * 100)) : 0);
  });
  if (code !== 0) throw new Error(err.trim().split('\n').pop() || 'ffmpeg failed');
  const url = pathToFileURL(out).href;
  proxies.set(file, url);
  return url;
}

// ------------------------------------------------------------------ video export
/* Pull-based pipeline:
 *   decoder: ffmpeg -> raw RGBA frames already averaged down to cols x rows (one pixel per character)
 *   renderer: grid -> glyphs on the GPU (same AsciiRenderer as the screensaver) -> readPixels
 *   encoder: raw RGBA frames -> MP4 (H.264 + original audio) or GIF */
let job = null;

class FrameReader {
  constructor(stream, frameBytes) {
    this.stream = stream; this.size = frameBytes; this.chunks = []; this.len = 0; this.ended = false; this.waiter = null;
    stream.on('data', (d) => { this.chunks.push(d); this.len += d.length; if (this.len > this.size * 6) stream.pause(); this._wake(); });
    stream.on('end', () => { this.ended = true; this._wake(); });
    stream.on('close', () => { this.ended = true; this._wake(); });
  }
  _wake() { if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } }
  async next() {
    while (this.len < this.size && !this.ended) await new Promise(r => { this.waiter = r; });
    if (this.len < this.size) return null;
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.len);
    const frame = Buffer.from(all.subarray(0, this.size));
    const rest = all.subarray(this.size);
    this.chunks = rest.length ? [rest] : []; this.len = rest.length;
    if (this.len < this.size * 3) this.stream.resume();
    return frame;
  }
}

function killJob() {
  if (!job) return;
  const j = job; job = null;
  for (const p of [j.dec, j.enc]) try { p.kill('SIGKILL'); } catch {}
  setTimeout(() => fs.promises.unlink(j.tmp).catch(() => {}), 500);
}

function startExport(o) {
  killJob();
  const ext = path.extname(o.out).toLowerCase();
  const tmp = o.out.slice(0, o.out.length - ext.length) + '.part' + ext;
  const fps = Math.max(1, Math.min(60, +o.fps || 30));
  const trim = [];
  if (o.start > 0) trim.push('-ss', String(o.start));
  if (o.end > 0 && o.end > (o.start || 0)) trim.push('-t', String(o.end - (o.start || 0)));
  const dec = spawn(ffmpegPath(), ['-hide_banner', '-nostats', ...trim, '-i', o.src, '-an', '-sn', '-dn',
    '-vf', `fps=${fps},scale=${o.cols}:${o.rows}:flags=area,format=rgba`, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { windowsHide: true });
  const raw = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${o.width}x${o.height}`, '-framerate', String(fps), '-i', 'pipe:0'];
  const even = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  let encArgs;
  if (ext === '.gif') {
    encArgs = [...raw, '-vf', `vflip,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none`, '-loop', '0', tmp];
  } else {
    const audio = o.audio ? [...trim, '-i', o.src, '-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'aac', '-b:a', '192k', '-shortest'] : [];
    encArgs = [...raw, ...audio, '-vf', `vflip,${even}`, '-c:v', 'libx264', '-preset', 'medium', '-crf', String(o.crf || 17),
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp];
  }
  const enc = spawn(ffmpegPath(), ['-hide_banner', '-nostats', '-y', ...encArgs], { windowsHide: true });
  const j = { dec, enc, tmp, out: o.out, err: '', decErr: '', encDone: null };
  dec.stderr.on('data', d => { j.decErr = (j.decErr + d).slice(-4000); });
  enc.stderr.on('data', d => { j.err = (j.err + d).slice(-4000); });
  enc.stdin.on('error', () => {});
  j.encDone = new Promise(res => enc.on('close', code => res(code)));
  dec.on('error', e => { j.decErr += e.message; });
  enc.on('error', e => { j.err += e.message; });
  j.reader = new FrameReader(dec.stdout, o.cols * o.rows * 4);
  job = j;
  return true;
}

const lastLine = (s) => (s || '').trim().split('\n').filter(l => !/^\s*$/.test(l)).pop() || '';

// ------------------------------------------------------------------ IPC
ipcMain.handle('open-dialog', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Open image or video', properties: ['openFile'],
    filters: [{ name: 'Images and videos', extensions: [...IMAGE_EXT, ...VIDEO_EXT] }, { name: 'All files', extensions: ['*'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  return describe(r.filePaths[0]);
});
ipcMain.handle('describe', (_e, file) => describe(file));
ipcMain.handle('make-proxy', (_e, file, kind) => makeProxy(file, kind));

ipcMain.handle('choose-save', async (_e, defaultName, kind) => {
  if (process.env.M2A_TEST_SAVE_DIR) return path.join(process.env.M2A_TEST_SAVE_DIR, defaultName);   // test harness only
  const filters = {
    png: [{ name: 'PNG image', extensions: ['png'] }], txt: [{ name: 'Text', extensions: ['txt'] }],
    html: [{ name: 'HTML page', extensions: ['html'] }], mp4: [{ name: 'MP4 video', extensions: ['mp4'] }],
    gif: [{ name: 'Animated GIF', extensions: ['gif'] }],
  }[kind];
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(lastDir || app.getPath('pictures'), defaultName), filters });
  if (r.canceled || !r.filePath) return null;
  let p = r.filePath;
  if (path.extname(p).toLowerCase() !== '.' + kind) p += '.' + kind;
  lastDir = path.dirname(p);
  return p;
});
let lastDir = null;

/* Write, then read back the size so we only report success when the file really landed. */
ipcMain.handle('write-file', async (_e, file, data) => {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  await fs.promises.writeFile(file, buf);
  const st = await fs.promises.stat(file);
  if (st.size !== buf.length) throw new Error(`Only ${st.size} of ${buf.length} bytes were written`);
  return { path: file, bytes: st.size };
});

ipcMain.handle('export-start', (_e, o) => startExport(o));
ipcMain.handle('export-next', async () => {
  if (!job) return null;
  const f = await job.reader.next();
  return f;
});
ipcMain.handle('export-write', async (_e, pixels) => {
  const j = job;
  if (!j) throw new Error('cancelled');
  if (j.enc.exitCode !== null) throw new Error(lastLine(j.err) || 'encoder stopped');
  const buf = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  if (!j.enc.stdin.write(buf)) await new Promise((res, rej) => {
    const done = () => { j.enc.removeListener('close', fail); res(); };
    const fail = () => { j.enc.stdin.removeListener('drain', done); rej(new Error(lastLine(j.err) || 'encoder stopped')); };
    j.enc.stdin.once('drain', done); j.enc.once('close', fail);
  });
  return true;
});
ipcMain.handle('export-finish', async () => {
  const j = job;
  if (!j) throw new Error('cancelled');
  j.enc.stdin.end();
  const code = await j.encDone;
  job = null;
  if (code !== 0) { fs.promises.unlink(j.tmp).catch(() => {}); throw new Error(lastLine(j.err) || `ffmpeg exited ${code}`); }
  const st = await fs.promises.stat(j.tmp);                  // confirm the file landed
  if (!st.size) throw new Error('empty output');
  await fs.promises.rename(j.tmp, j.out);
  const st2 = await fs.promises.stat(j.out);
  return { path: j.out, bytes: st2.size, decoderNote: lastLine(j.decErr) };
});
ipcMain.handle('export-cancel', () => { killJob(); return true; });
ipcMain.on('reveal', (_e, p) => shell.showItemInFolder(p));

// ------------------------------------------------------------------ app
const firstFileArg = (argv) => argv.slice(app.isPackaged ? 1 : 2).find(a => a && !a.startsWith('-') && fs.existsSync(a) && fs.statSync(a).isFile());

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', async (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const f = firstFileArg(argv);
    if (f) describe(f).then(i => win.webContents.send('open-file', i), e => win.webContents.send('open-error', e.message));
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    win = new BrowserWindow({
      width: 1280, height: 800, minWidth: 900, minHeight: 600, backgroundColor: '#0a0a0a', title: 'Media to ASCII',
      icon: path.join(__dirname, 'assets', 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
    });
    win.loadFile(path.join(__dirname, 'src', 'index.html'));
    win.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'F12' && !app.isPackaged) win.webContents.toggleDevTools();
    });
    const f = firstFileArg(process.argv);
    if (f) win.webContents.once('did-finish-load', () => describe(f).then(i => win.webContents.send('open-file', i), e => win.webContents.send('open-error', e.message)));
    win.on('closed', () => { win = null; });
  });
  app.on('window-all-closed', () => { killJob(); app.quit(); });
  app.on('will-quit', () => { try { fs.rmSync(tmpDir(), { recursive: true, force: true }); } catch {} });
}
