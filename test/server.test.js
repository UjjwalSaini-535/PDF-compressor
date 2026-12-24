'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { PDFDocument } = require('pdf-lib');
const { createServer } = require('../server');
const { JobQueue } = require('../src/jobs');
const { createZip } = require('../src/zip');
const fx = require('./fixtures/make-fixture');

let srv;
let imagePdf;
let dupPdf;

test.before(async () => {
  imagePdf = await fx.makeImagePdf();
  dupPdf = await fx.makeDuplicatePdf();
  srv = await createServer({ port: 0, queue: new JobQueue({ concurrency: 1, maxQueued: 5 }) });
});
test.after(() => srv.close());

function form(files, fields) {
  const fd = new FormData();
  for (const [name, buf] of files) fd.append('files', new Blob([buf], { type: 'application/pdf' }), name);
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  return fd;
}

/** Read an SSE stream until a done/error event. Returns all events. */
async function readEvents(url) {
  const res = await fetch(url);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const type = /^event: (.*)$/m.exec(chunk)?.[1];
      const data = /^data: (.*)$/m.exec(chunk)?.[1];
      if (type) events.push({ type, data: JSON.parse(data) });
      if (type === 'done' || type === 'error') {
        reader.cancel();
        return events;
      }
    }
  }
  return events;
}

/** Minimal ZIP reader: returns [{name, data}] using the central directory. */
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtra = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + lNameLen + lExtra, local + 30 + lNameLen + lExtra + size);
    assert.equal(zlib.crc32(data) >>> 0, crc, `CRC of ${name}`);
    out.push({ name, data });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

test('job flow: upload two files, SSE progress, download, ZIP', async () => {
  const res = await fetch(`${srv.url}/api/jobs`, {
    method: 'POST',
    body: form([['photo.pdf', imagePdf], ['slides é.pdf', dupPdf]], { mode: 'percent', percent: 40 }),
  });
  assert.equal(res.status, 202);
  const jobs = await res.json();
  assert.equal(jobs.length, 2);
  assert.equal(jobs[1].name, 'slides é.pdf', 'UTF-8 file names are preserved');

  for (const job of jobs) {
    const events = await readEvents(`${srv.url}/api/jobs/${job.id}/events`);
    const last = events.at(-1);
    assert.equal(last.type, 'done', JSON.stringify(last));
    assert.equal(last.data.targetMet, true);
    // The first (image-heavy) file is still running when we subscribe; the second
    // may already be finished by then, in which case only `done` is sent.
    if (job === jobs[0]) assert.ok(events.some((e) => e.type === 'progress' && e.data.stage === 'searching'));

    const dl = await fetch(`${srv.url}/api/jobs/${job.id}/download`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /-compressed\.pdf/);
    const pdf = Buffer.from(await dl.arrayBuffer());
    assert.equal(pdf.length, last.data.finalSize);
    await PDFDocument.load(pdf);
  }

  const zipRes = await fetch(`${srv.url}/api/zip?ids=${jobs.map((j) => j.id).join(',')}`);
  assert.equal(zipRes.status, 200);
  const entries = readZip(Buffer.from(await zipRes.arrayBuffer()));
  assert.deepEqual(entries.map((e) => e.name), ['photo-compressed.pdf', 'slides é-compressed.pdf']);
  for (const e of entries) await PDFDocument.load(e.data);
});

test('target-size mode through the job API', async () => {
  const targetMB = 0.5;
  const [job] = await (await fetch(`${srv.url}/api/jobs`, {
    method: 'POST',
    body: form([['photo.pdf', imagePdf]], { mode: 'size', targetMB, minQuality: 0, minDpi: 0 }),
  })).json();
  const last = (await readEvents(`${srv.url}/api/jobs/${job.id}/events`)).at(-1);
  assert.equal(last.type, 'done');
  assert.ok(last.data.finalSize <= targetMB * 1024 * 1024);
});

test('invalid input is reported as an SSE error or a 400', async () => {
  const bad = await fetch(`${srv.url}/api/jobs`, { method: 'POST', body: form([['x.pdf', imagePdf]], { mode: 'percent', percent: 99 }) });
  const [job] = await bad.json();
  const last = (await readEvents(`${srv.url}/api/jobs/${job.id}/events`)).at(-1);
  assert.equal(last.type, 'error');
  assert.match(last.data.error, /between 1 and 90/);

  const none = await fetch(`${srv.url}/api/jobs`, { method: 'POST', body: form([], { percent: 30 }) });
  assert.equal(none.status, 400);

  const size = await fetch(`${srv.url}/api/jobs`, { method: 'POST', body: form([['x.pdf', imagePdf]], { mode: 'size', targetMB: 'abc' }) });
  assert.equal(size.status, 400);
});

test('queue limit returns 503 when too many files are pending', async () => {
  const files = Array.from({ length: 6 }, (_, i) => [`f${i}.pdf`, imagePdf]);
  const res = await fetch(`${srv.url}/api/jobs`, { method: 'POST', body: form(files, { percent: 30 }) });
  assert.equal(res.status, 503);
});

test('unknown job ids give 404', async () => {
  assert.equal((await fetch(`${srv.url}/api/jobs/nope/download`)).status, 404);
  assert.equal((await fetch(`${srv.url}/api/jobs/nope/events`)).status, 404);
  assert.equal((await fetch(`${srv.url}/api/zip?ids=nope`)).status, 404);
});

test('synchronous /api/compress still works', async () => {
  const fd = new FormData();
  fd.append('file', new Blob([imagePdf]), 'photo.pdf');
  fd.append('percent', '40');
  const res = await fetch(`${srv.url}/api/compress`, { method: 'POST', body: fd });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-target-met'), 'true');
  assert.equal(Number(res.headers.get('x-final-size')), (await res.arrayBuffer()).byteLength);
});

test('server listens on loopback only', () => {
  assert.equal(srv.server.address().address, '127.0.0.1');
});

test('zip writer de-duplicates names', () => {
  const entries = readZip(createZip([
    { name: 'a.pdf', data: Buffer.from('1') },
    { name: 'a.pdf', data: Buffer.from('2') },
    { name: 'A.pdf', data: Buffer.from('3') },
  ]));
  assert.deepEqual(entries.map((e) => e.name), ['a.pdf', 'a (2).pdf', 'A (3).pdf']);
  assert.equal(entries[1].data.toString(), '2');
});
