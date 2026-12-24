# PDF Compressor

Shrink PDFs by a percentage or to a target size, using the gentlest settings that reach it. Text, fonts and vector graphics are never altered. Everything runs locally: files are processed in memory and never leave your computer.

## Run it

| What | Command |
|---|---|
| Install | `npm install` |
| Web app | `npm start`, then open http://localhost:3000 |
| Desktop app (own window) | `npm run desktop` |
| Command line | `npm run cli -- <file or folder> -p 40` |
| Tests | `npm test` (engine, server, CLI) and `npm run test:ui` (drives the real UI in Electron) |
| Sample PDFs to try | `npm run samples` (writes them to `test/fixtures/`) |

Stop the web server with `Ctrl+C`. The server only accepts connections from this computer (127.0.0.1). To change the port, set `PORT` (for example `$env:PORT=3001; npm start`).

## Features

- **Percentage or target size.** Choose "50% smaller" or "at most 2 MB". The page shows the expected size before you start.
- **Batch.** Drop up to 20 PDFs at once (100 MB each). Each file gets a live progress bar, and you can download them one by one or all as a ZIP.
- **Before/after preview.** The original and compressed PDFs appear side by side, in the browser's own PDF viewer.
- **Quality limits** (under Advanced):
  - A minimum JPEG quality.
  - A minimum resolution in DPI. The DPI is measured from how large each image is actually drawn on the page.

  Compression stops at these limits even if the target isn't reached yet.
- **Honest results.** Each file reports its original, target and final size, the reduction achieved, and how it was achieved. A warning appears when the target can't be met safely.

## How it keeps quality

1. **Lossless clean-up** comes first, with no visible change:
   - It removes metadata, thumbnails and unused objects.
   - It merges duplicate images, fonts and streams, for example a logo repeated on every slide.
   - It compresses streams that were stored uncompressed, and uses compact object streams.
2. **Images, only if still needed:**
   - The app searches a fine-grained ladder: JPEG quality 95 → 50 at full resolution, then resolution 95% → 35%.
   - It picks the least aggressive step that meets the target. A fast encoder finds that step, and the final file uses a thorough encoder (trellis quantisation).
   - An image is replaced only if the new version is smaller.
   - Supported images:
     - RGB and grayscale JPEGs.
     - Lossless (Flate) images, including those stored with PNG/TIFF predictors, which covers most scans and Office exports.
     - Adobe CMYK JPEGs, with a colour check that confirms the inks stay unchanged.
   - Left untouched: transparency masks, Indexed or 1-bit images, JBIG2, JPEG2000, raw CMYK, and images under 10 KB.
3. **Safety nets:**
   - The app never returns a file larger than the original.
   - It gives up gracefully after 3 minutes and returns the best result found so far.
   - It skips images over 60 megapixels.
   - It handles one heavy job at a time and queues up to 25.

**Known limits:**
- Password-protected PDFs aren't supported; remove the password first, for example with "Print to PDF".
- Fonts that are already embedded aren't subset.
- Because file size changes in steps, the result usually lands at or slightly past the requested size.

## Command line

```
pdfcompress <file.pdf | folder> ... [options]

  -p, --percent <n>       Reduce each file by n percent (1-90)       [default: 30]
  -s, --size <size>       Instead, make each file at most this size, e.g. 2MB, 800KB
      --min-quality <n>   Never use JPEG quality below n (e.g. 70)
      --min-dpi <n>       Never reduce image resolution below n DPI (e.g. 150)
  -o, --out <dir>         Output folder [default: next to each input]
      --suffix <text>     Output file name suffix [default: -compressed]
```

Example: `npm run cli -- scans/ -s 2MB --min-dpi 150 -o compressed/`

## HTTP API

| Route | Purpose |
|---|---|
| `POST /api/jobs` | Multipart `files` (1–20) plus `mode=percent\|size`, `percent`, `targetMB`, `minQuality`, `minDpi`. Returns `[{id, name, size}]`. |
| `GET /api/jobs/:id/events` | Server-Sent Events: `progress`, then `done` (result details) or `error` |
| `GET /api/jobs/:id/download` | The compressed PDF (`?inline=1` to display it in the page instead) |
| `GET /api/zip?ids=a,b` | A ZIP of finished files |
| `POST /api/compress` | Synchronous single file (`file` plus the same fields). Result details come back in `X-*` headers. |

Results are kept in memory for 15 minutes, then discarded.

```bash
curl -F file=@report.pdf -F percent=40 -o report-small.pdf -D - http://localhost:3000/api/compress
```

## Layout

```
server.js             Express app, job and ZIP routes (createApp / createServer)
src/compressor.js     Target handling, quality ladder search, limits, progress, deadline
src/lossless.js       Metadata and unused-object removal, duplicate merging, object streams
src/images.js         Image detection, decoding, JPEG/CMYK re-encoding, DPI floor
src/placement.js      Content-stream reader: how large each image is drawn (for DPI)
src/predictors.js     PNG/TIFF predictor decoding
src/jobs.js           In-memory job queue with progress events
src/zip.js            Small ZIP writer
public/               Web UI
bin/pdfcompress.js    Command-line tool
desktop/main.js       Electron desktop wrapper
test/                 Tests and fixture generators
```

Set `PDFC_DEBUG=1` to log why an individual image couldn't be re-encoded.
