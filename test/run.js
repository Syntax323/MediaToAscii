// Test driver: starts the real app with saves redirected to $M2A_TEST_SAVE_DIR, drives it, takes screenshots.
const { app, BrowserWindow } = require('electron');
const path = require('path'), fs = require('fs');
app.commandLine.appendSwitch('enable-unsafe-swiftshader'); app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.on('browser-window-created', (_e, w) => w.webContents.on('console-message', (e) => console.log('[page]', e.message)));
require('../main.js');
const OUT = process.env.M2A_TEST_SAVE_DIR, MEDIA = process.env.TEST_MEDIA;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
app.whenReady().then(async () => {
  await sleep(1500);
  const w = BrowserWindow.getAllWindows()[0];
  const logs = [];
  w.webContents.on('console-message', (e) => logs.push(`[${e.level}] ${e.message}`));
  const js = (code) => w.webContents.executeJavaScript(code);
  const shot = async (name) => fs.writeFileSync(path.join(OUT, name), (await w.webContents.capturePage()).toPNG());
  const msg = () => js(`document.getElementById('msg').textContent`);
  const step = async (label, fn) => { try { const r = await fn(); console.log('OK  ', label, r === undefined ? '' : JSON.stringify(r)); } catch (e) { console.log('FAIL', label, e.message); } };
  await shot('00-empty.png');

  await step('open image', () => js(`__m2a.openPath(${JSON.stringify(path.join(MEDIA, 'photo.jpg'))}).then(()=>new Promise(r=>setTimeout(r,1500))).then(()=>document.getElementById('sizeHint').textContent)`));
  await step('canvas fit', () => js(`(()=>{const c=document.getElementById('out'), p=document.getElementById('preview'); return [c.width,c.height,c.style.cssText,c.clientWidth,p.clientWidth,p.clientHeight]})()`));
  await shot('01-image.png');
  for (const a of ['png', 'txt', 'html']) await step('image ' + a, async () => { await js(`__m2a.actions.${a}()`); return msg(); });
  await step('image detailed amber', async () => { await js(`document.querySelector('[data-key=charset] [data-val=detailed]').click(); document.querySelector('[data-key=colorMode] [data-val=amber]').click();`); await sleep(500); });
  await shot('02-image-amber.png');
  await js(`document.querySelector('[data-key=charset] [data-val=classic]').click(); document.querySelector('[data-key=colorMode] [data-val=color]').click();`);

  await step('open video', () => js(`__m2a.openPath(${JSON.stringify(path.join(MEDIA, 'clip.mp4'))}).then(()=>new Promise(r=>setTimeout(r,2500))).then(()=>[document.getElementById('fileInfo').textContent, document.getElementById('sizeHint').textContent])`));
  await shot('03-video.png');
  await step('frame png', async () => { await js(`__m2a.actions.png()`); return msg(); });
  await step('export mp4', async () => { await js(`__m2a.actions.video()`); return msg(); });
  await step('export gif 10fps range', async () => {
    await js(`document.querySelector('[data-key=format] [data-val=gif]').click(); document.querySelector('[data-key=fps] [data-val="10"]').click();
      document.getElementById('rangeStart').value='1'; document.getElementById('rangeEnd').value='0:03';`);
    await js(`__m2a.actions.video()`); return msg();
  });
  await js(`document.querySelector('[data-key=format] [data-val=mp4]').click(); document.querySelector('[data-key=fps] [data-val=source]').click(); document.getElementById('rangeStart').value=''; document.getElementById('rangeEnd').value='';`);

  await step('open mkv (needs preview proxy)', () => js(`__m2a.openPath(${JSON.stringify(path.join(MEDIA, 'legacy.avi'))}).then(()=>new Promise(r=>setTimeout(r,6000))).then(()=>[document.getElementById('fileInfo').textContent, document.getElementById('msg').textContent])`));
  await shot('04-avi-proxy.png');
  await step('open animated gif', () => js(`__m2a.openPath(${JSON.stringify(path.join(MEDIA, 'anim.gif'))}).then(()=>new Promise(r=>setTimeout(r,5000))).then(()=>[document.body.dataset.kind, document.getElementById('fileInfo').textContent, document.getElementById('msg').textContent])`));
  await shot('05-gif.png');
  await step('open tiff (image proxy)', () => js(`__m2a.openPath(${JSON.stringify(path.join(MEDIA, 'scan.tif'))}).then(()=>new Promise(r=>setTimeout(r,3000))).then(()=>[document.body.dataset.kind, document.getElementById('fileInfo').textContent, document.getElementById('msg').textContent])`));
  await shot('06-tiff.png');
  await step('open junk', () => js(`__m2a.openPath(${JSON.stringify(path.join(MEDIA, 'junk.txt'))}).then(()=>new Promise(r=>setTimeout(r,800))).then(()=>document.getElementById('msg').textContent)`));
  fs.writeFileSync(path.join(OUT, 'console.log'), logs.join('\n'));
  console.log('console lines:', logs.length);
  app.exit(0);
});
