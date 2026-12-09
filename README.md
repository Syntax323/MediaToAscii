# Media to ASCII

A standalone Windows app that turns pictures and videos into ASCII art, using the same
WebGL ASCII renderer as ASCII Saver (`src/engine.js` is copied from `AsciiSS/src/engine.js`).

- **Images** (PNG, JPG, WebP, BMP, GIF, TIFF, HEIC...): save as PNG, plain TXT, colored HTML, or copy the text.
- **Videos** (MP4, MKV, WebM, MOV, AVI, animated GIF...): live ASCII preview, then export the whole clip
  or a range as MP4 (keeps the original audio) or GIF. Single frames can be saved as PNG/TXT too.
- Look controls: character set (classic, detailed, blocks, binary), color (full color, B&W, green, amber),
  columns, glyph size, brightness, contrast. Output size = columns × glyph cell size, capped at 8192 px.

## Run it
Open `dist\Media to ASCII-win32-x64\Media to ASCII.exe`, then drop a file on the window (or Ctrl+O).
You can also drag a file onto the .exe. `releases\` has the same build zipped.

Keys: Ctrl+O open, Ctrl+S save PNG / export video, Space play/pause, Left/Right seek 5 s.

## How it works
1. The picture or current video frame is averaged down to one pixel per character cell.
2. `AsciiRenderer` (from the screensaver) picks a glyph per cell by brightness and colors it on the GPU.
3. Video export: ffmpeg decodes the source straight to that cell grid, the renderer draws each frame,
   and a second ffmpeg encodes the result (H.264 + original audio, or a palette-optimized GIF).
   Files Chromium can't preview (AVI, HEIC, TIFF, animated GIF...) get a temporary preview copy;
   export always reads the original.

## Project layout
- `main.js` - main process: window, open/save dialogs, ffmpeg probe, preview copies, video export pipeline
- `preload.js` - bridge between the page and the main process
- `src/engine.js` - the ASCII Saver renderer (plus three export lines)
- `src/index.html`, `src/app.css`, `src/app.js` - the UI
- `assets/` - icons; `test/` - automated test driver and sample media (not packaged)

## Build
    npm install
    npm start          # run from source
    npm run pack       # writes dist\Media to ASCII-win32-x64

On Linux/macOS, install the Windows ffmpeg first: `npm_config_platform=win32 npm_config_arch=x64 npm i ffmpeg-static`.

Test (Linux, from source): `M2A_FFMPEG=$(which ffmpeg) M2A_TEST_SAVE_DIR=/tmp/out TEST_MEDIA=test/media xvfb-run electron --no-sandbox test/run.js`
