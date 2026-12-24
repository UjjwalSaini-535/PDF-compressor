'use strict';

const path = require('path');
const express = require('express');
const multer = require('multer');
const { compressPdf } = require('./src/compressor');
const { JobQueue } = require('./src/jobs');
const { createZip } = require('./src/zip');

const MAX_UPLOAD_MB = 100;
const MAX_FILES = 20;

/** multer/busboy decodes non-ASCII file names as latin1; recover UTF-8 names. */
function fileName(raw) {
  const name = path.basename(raw || 'document.pdf');
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  return utf8.includes('�') ? name : utf8;
}

const compressedName = (name) => `${name.replace(/\.pdf$/i, '')}-compressed.pdf`;

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

/** Turn form fields into compressor options. */
function parseOptions(body = {}) {
  const opts = {
    minQuality: body.minQuality ? Number(body.minQuality) : 0,
    minDpi: body.minDpi ? Number(body.minDpi) : 0,
  };
  if (body.mode === 'size') {
    const mb = Number(body.targetMB);
    if (!Number.isFinite(mb) || mb <= 0) throw badRequest('Please enter a target size in MB.');
    opts.targetBytes = Math.floor(mb * 1024 * 1024);
  } else {
    opts.percent = Number(body.percent);
  }
  return opts;
}

/**
 * @param {{queue?: JobQueue}} [deps]
 */
function createApp({ queue = new JobQueue({ concurrency: Number(process.env.JOB_CONCURRENCY) || 1 }) } = {}) {
  const app = express();
  app.locals.queue = queue;

  const upload = multer({
    storage: multer.memoryStorage(), // uploads never touch the disk
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: MAX_FILES },
  });

  app.use(express.static(path.join(__dirname, 'public')));

  // --- Job API (used by the web UI) -------------------------------------

  app.post('/api/jobs', upload.array('files', MAX_FILES), (req, res, next) => {
    try {
      const files = req.files || [];
      if (!files.length) throw badRequest('Please choose at least one PDF file.');
      const options = parseOptions(req.body);
      if (queue.pending + files.length > queue.maxQueued) {
        const e = new Error('The server is busy with other files. Please try again in a moment.');
        e.status = 503;
        throw e;
      }
      const created = files.map((f) => {
        const job = queue.create({ name: fileName(f.originalname), buffer: f.buffer, options });
        return { id: job.id, name: job.name, size: f.size };
      });
      res.status(202).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = queue.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found (it may have expired).' });
    res.json(queue.view(job));
  });

  // Server-Sent Events: progress, then done/error.
  app.get('/api/jobs/:id/events', (req, res) => {
    const job = queue.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found (it may have expired).' });

    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = ({ type, data }) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

    const view = queue.view(job);
    if (job.state === 'done') return send({ type: 'done', data: view.result }), res.end();
    if (job.state === 'error') return send({ type: 'error', data: { error: job.error } }), res.end();

    send({ type: 'progress', data: job.progress });
    const onEvent = (evt) => {
      send(evt);
      if (evt.type !== 'progress') cleanup(true);
    };
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    const cleanup = (end) => {
      clearInterval(keepAlive);
      job.events.off('event', onEvent);
      if (end) res.end();
    };
    job.events.on('event', onEvent);
    req.on('close', () => cleanup(false));
  });

  app.get('/api/jobs/:id/download', (req, res) => {
    const job = queue.get(req.params.id);
    if (!job || job.state !== 'done') return res.status(404).json({ error: 'Result not available.' });
    const disposition = contentDisposition(compressedName(job.name));
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Length': job.result.buffer.length,
      // ?inline=1 lets the preview show the PDF inside the page instead of downloading it.
      'Content-Disposition': req.query.inline ? disposition.replace(/^attachment/, 'inline') : disposition,
    });
    res.send(job.result.buffer);
  });

  app.get('/api/zip', (req, res) => {
    const ids = String(req.query.ids || '').split(',').filter(Boolean);
    const jobs = ids.map((id) => queue.get(id)).filter((j) => j && j.state === 'done');
    if (!jobs.length) return res.status(404).json({ error: 'No finished files to download.' });
    const zip = createZip(jobs.map((j) => ({ name: compressedName(j.name), data: j.result.buffer })));
    res.set({
      'Content-Type': 'application/zip',
      'Content-Length': zip.length,
      'Content-Disposition': contentDisposition('compressed-pdfs.zip'),
    });
    res.send(zip);
  });

  // --- Simple synchronous API (handy for curl/scripts) --------------------

  app.post('/api/compress', upload.single('file'), async (req, res, next) => {
    try {
      if (!req.file) throw badRequest('Please choose a PDF file to upload.');
      const result = await compressPdf(req.file.buffer, parseOptions(req.body));
      res.set({
        'Content-Type': 'application/pdf',
        'Content-Length': result.finalSize,
        'Content-Disposition': contentDisposition(compressedName(fileName(req.file.originalname))),
        'X-Original-Size': result.originalSize,
        'X-Target-Size': result.targetSize,
        'X-Final-Size': result.finalSize,
        'X-Requested-Percent': result.requestedPercent,
        'X-Achieved-Percent': result.achievedPercent,
        'X-Target-Met': String(result.targetMet),
        'X-Quality-Level': result.level,
        'X-Images-Changed': result.imagesChanged,
        'X-Images-Skipped': result.imagesSkipped,
        'X-Duplicates-Removed': result.duplicatesRemoved,
        'X-Timed-Out': String(result.timedOut),
      });
      res.send(result.buffer);
    } catch (err) {
      next(err);
    }
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? `File is too large (max ${MAX_UPLOAD_MB} MB).`
          : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
            ? `Too many files (max ${MAX_FILES} at once).`
            : err.message;
      return res.status(400).json({ error: msg });
    }
    const status = err.status || 500;
    if (status >= 500 && status !== 503) console.error(err);
    res.status(status).json({ error: status >= 500 && status !== 503 ? 'Compression failed due to an internal error.' : err.message });
  });

  return app;
}

/**
 * Start the server. Binds to the loopback interface by default, so the app is
 * reachable from this computer only.
 * @returns {Promise<{url: string, server: import('http').Server, close: () => Promise<void>}>}
 */
function createServer({ port = 3000, host = '127.0.0.1', queue } = {}) {
  const app = createApp(queue ? { queue } : undefined);
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      const { port: actual } = server.address();
      resolve({
        url: `http://localhost:${actual}`,
        server,
        close: () =>
          new Promise((r) => {
            app.locals.queue.close();
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  createServer({ port: Number(process.env.PORT) || 3000, host: process.env.HOST || '127.0.0.1' })
    .then(({ url }) => console.log(`PDF compressor running at ${url}`))
    .catch((err) => {
      console.error(err.code === 'EADDRINUSE' ? 'Port is already in use. Set PORT to use another one.' : err);
      process.exit(1);
    });
}

module.exports = { createApp, createServer, parseOptions };
