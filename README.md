# PDF Compressor

Make PDFs smaller by the amount you choose, without harming text quality and without uploading anything.

Pick **"50% smaller"** or **"at most 2 MB"**. The app finds the gentlest settings that reach that size. Text, fonts and vector graphics are never touched; only embedded images are re-encoded, and only as much as needed. Everything runs on your own computer: files are processed in memory, never uploaded and never saved to disk.

It comes as a **desktop app (.exe)**, a **web app** that runs on your own computer, and a **command-line tool**.

---

## Contents

- [Features](#features)
- [Download and run (Windows .exe)](#download-and-run-windows-exe)
- [Run from source](#run-from-source)
- [Using the app](#using-the-app)
- [Command line](#command-line)
- [How it keeps quality](#how-it-keeps-quality)
- [Limitations](#limitations)
- [Privacy](#privacy)
- [HTTP API](#http-api)
- [Development](#development)
- [License](#license)

---

## Features

- **Two ways to set the target:** a percentage (1–90%) or a maximum size in **KB, MB or GB**.
- **Size preview:** the expected final size is shown before you start.
- **Quality first:**
  - Lossless clean-up runs first.
  - Images are re-encoded only if still needed, at the highest quality that meets the target.
  - Text, fonts and vector graphics are never modified.
- **Quality limits:** you can set a minimum JPEG quality and a minimum resolution (DPI), so prints stay sharp.
- **Batch:** compress up to 20 PDFs at once (100 MB each), each with a live progress bar.
- **Before/after preview:** see the original and the compressed PDF side by side before downloading.
- **Downloads:** save files one by one, or all at once as a ZIP.
- **Compress again:** change the settings and re-run. A confirmation appears before existing results would be lost, and you can choose to compress only newly added files.
- **Honest results:** each file shows its original, target and final size, how the reduction was achieved, and a clear warning when the target can't be reached safely.
- **Wide image support:** photos (JPEG), grayscale scans, lossless images from scanners and Office exports, and CMYK images from print-ready PDFs.
- **Safe by design:**
  - The output is never larger than the input.
  - Very large or broken files are handled gracefully.
  - A job stops after 3 minutes and returns the best result found so far.

## Download and run (Windows .exe)

1. Download `PDF-Compressor-<version>-portable.exe`, from this repository's **Releases** page or wherever you keep your builds.
2. Double-click it. You don't need to install anything, and no Node.js or other runtime is required.

**Requirements:**
- Windows 10 or 11, 64-bit.
- About 400 MB of free disk space while it runs.
- No internet connection.

**Notes:**
- On first launch Windows may show **"Windows protected your PC"**, because the build isn't code-signed. Click **More info → Run anyway**.
- The portable build unpacks itself on every start, so it takes about 15–20 seconds to open.

## Run from source

Requires **Node.js 22 or newer**.

```bash
npm install
npm start            # web app at http://localhost:3000
npm run desktop      # same app in its own window (Electron)
```

The web server only accepts connections from this computer (`127.0.0.1`). To use a different port, set `PORT`:

```powershell
$env:PORT=3001; npm start      # PowerShell
```

```bash
PORT=3001 npm start            # macOS / Linux
```

Stop it with `Ctrl+C`.

To get some sample PDFs to try (a photo document, a scan, a CMYK file, a form, duplicated images, text only), run:

```bash
npm run samples      # writes them to test/fixtures/
```

## Using the app

1. **Add PDFs:** drop them on the page or click *browse*.
2. **Choose a target:**
   - **Percentage:** "Reduce size by 40%".
   - **Target size:** "Make each file at most 500 KB". Files already under the target are skipped.
3. *(Optional)* Open **Advanced: quality limits**:
   - **Minimum image quality:** never re-encode images below this JPEG quality.
   - **Minimum resolution:** never shrink images below this DPI. For example, use 150 for office printing or 300 for high-quality print.
4. Click **Compress** and watch the progress of each file.
5. For each file, check the result, then click **Preview** to compare it side by side with the original, and **Download**. With several files you can use **Download all (ZIP)**.
6. To try other settings, change them and click **Compress again**.

**Result badges:**

| Badge | Meaning |
|---|---|
| **Done** | The target was met. |
| **Partly reduced** | The file was made smaller, but the target couldn't be reached without degrading text, fonts or vectors, or breaking your quality limits. The achieved % is shown. |
| **Already small enough** | The file was already under the target size, so nothing was done. |
| **Failed** | The file couldn't be processed. The reason is shown, for example a password-protected PDF. |

## Command line

```
pdfcompress <file.pdf | folder> ... [options]

  -p, --percent <n>       Reduce each file by n percent (1-90)       [default: 30]
  -s, --size <size>       Instead, make each file at most this size, e.g. 2MB, 800KB
      --min-quality <n>   Never use JPEG quality below n (e.g. 70)
      --min-dpi <n>       Never reduce image resolution below n DPI (e.g. 150)
  -o, --out <dir>         Output folder [default: next to each input]
      --suffix <text>     Output file name suffix [default: -compressed]
  -h, --help              Show help
```

From the project folder:

```bash
npm run cli -- report.pdf -p 40
npm run cli -- scans/ -s 2MB --min-dpi 150 -o compressed/
```

When you pass a folder, the tool compresses every PDF in it (not in subfolders) and prints one line per file with the sizes and the % achieved.

## How it keeps quality

1. **Lossless clean-up.** This step makes no visible change:
   - Removes metadata, thumbnails and unused objects.
   - Merges duplicate images, fonts and streams, for example a logo repeated on every page.
   - Compresses streams that were stored uncompressed, and stores the file in a more compact structure.

   If this alone reaches the target, the app stops here.
2. **Image re-encoding.** This runs only if the target still isn't met:
   - The app searches a fine-grained ladder, from best to most aggressive: first JPEG quality 95 → 50 at full resolution, then resolution 95% → 35%.
   - A binary search with a fast encoder finds the **least aggressive** step that meets the target. A short refinement with a thorough encoder (trellis quantisation) then often allows a slightly higher quality for the same size.
   - An image is replaced only if the new version is smaller.
   - Images keep their size on the page; only their pixel density changes.
3. **Limits respected.** The minimum JPEG quality and minimum DPI are never crossed. Images already below the DPI floor are never resized.

Because file size changes in steps, the final file usually lands at or just past the requested size.

## Limitations

- **Password-protected PDFs aren't supported.** Remove the password first, for example by opening the file and using "Print to PDF".
- **Fonts already embedded in a PDF aren't subset,** so text-heavy PDFs can only shrink a little.
- **Some image types are left untouched:** 1-bit black-and-white, Indexed or palette images, JBIG2, JPEG 2000, raw (uncompressed) CMYK, transparency masks, and images under 10 KB.
- **The .exe is Windows-only.** The web app and CLI run anywhere Node.js 22+ runs.

## Privacy

- **No network use.** PDFs are processed on your computer; nothing is sent to the internet.
- **Nothing on disk.** Uploads and results are kept in memory only, and discarded after 15 minutes or when the app closes.
- **Local access only.** The built-in server listens on `127.0.0.1`, so other devices on your network can't reach it.

## HTTP API

The web app talks to a small local API, which you can also use from scripts.

| Method and route | Purpose |
|---|---|
| `POST /api/compress` | Compress one file synchronously. Multipart `file`, plus `percent`, *or* `mode=size` with `targetMB`. Optional: `minQuality`, `minDpi`. Returns the PDF, with the result details in `X-*` headers. |
| `POST /api/jobs` | Queue 1–20 files: multipart `files` plus the same fields. Returns `[{id, name, size}]`. |
| `GET /api/jobs/:id/events` | Server-Sent Events: `progress`, then `done` (the result details) or `error`. |
| `GET /api/jobs/:id/download` | The compressed PDF. Add `?inline=1` to display it in the page instead of downloading it. |
| `GET /api/zip?ids=a,b,c` | A ZIP of finished jobs |

Response headers from `/api/compress`:

| Header | Meaning |
|---|---|
| `X-Original-Size`, `X-Target-Size`, `X-Final-Size` | Sizes in bytes |
| `X-Requested-Percent`, `X-Achieved-Percent` | Requested vs actual reduction |
| `X-Target-Met` | `true` or `false` |
| `X-Quality-Level` | `lossless`, `original`, or `q<quality>@<scale>%` (for example `q85@100%`) |
| `X-Images-Changed`, `X-Images-Skipped`, `X-Duplicates-Removed` | Counts |
| `X-Timed-Out` | `true` if the 3-minute limit was hit |

Example:

```bash
curl -F file=@report.pdf -F percent=40 -o report-small.pdf -D - http://localhost:3000/api/compress
```

## Development

### Scripts

| Command | What it does |
|---|---|
| `npm start` | Start the web server |
| `npm run desktop` | Run the desktop app (Electron) |
| `npm run cli -- …` | Run the command-line tool |
| `npm test` | Engine, predictor, placement, server, ZIP and CLI tests (`node:test`) |
| `npm run test:ui` | End-to-end UI test inside Electron: drops real PDFs, compresses them, and checks the results, preview, ZIP and "Compress again" |
| `npm run samples` | Generate the sample PDFs in `test/fixtures/` |
| `npm run build:exe` | Build the portable Windows .exe into `dist/` |

Set `PDFC_DEBUG=1` to log why a particular image couldn't be re-encoded.

### Building the .exe

```bash
npm run build:exe
```

This produces `dist/PDF-Compressor-<version>-portable.exe` (about 110 MB). The build settings are in the `"build"` section of `package.json`. The image library (sharp) is unpacked from the app archive so its native code can load.

`dist/` and `*.exe` are git-ignored. GitHub rejects files over 100 MB in a normal push, so publish the .exe as a **Release** attachment instead.

### Project layout

```
server.js             Express app: job, download, ZIP and sync routes
src/compressor.js     Target handling, quality ladder search, limits, progress, deadline
src/lossless.js       Metadata and unused-object removal, duplicate merging, object streams
src/images.js         Image detection, decoding, JPEG/CMYK re-encoding, DPI floor
src/placement.js      Content-stream reader: how large each image is drawn (for DPI)
src/predictors.js     PNG/TIFF predictor decoding
src/jobs.js           In-memory job queue with progress events and expiry
src/zip.js            Small in-memory ZIP writer
public/               Web UI (HTML, CSS, JavaScript)
bin/pdfcompress.js    Command-line tool
desktop/main.js       Electron desktop wrapper
test/                 Tests, the UI smoke test and the sample PDF generators
```

### Built with

[pdf-lib](https://github.com/Hopding/pdf-lib) (reading and writing PDFs), [sharp](https://sharp.pixelplumbing.com/) (image encoding), [pako](https://github.com/nodeca/pako) (Flate), [Express](https://expressjs.com/) and [multer](https://github.com/expressjs/multer) (local server), and [Electron](https://www.electronjs.org/) with [electron-builder](https://www.electron.build/) (desktop app and .exe).

## License

MIT
