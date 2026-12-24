'use strict';

/**
 * End-to-end UI check, run inside Electron (Chromium):  npm run test:ui
 * Drops real PDFs on the page, compresses them, checks the results, the
 * preview and the ZIP button, and saves screenshots to SCREENSHOT_DIR
 * (default: the OS temp folder).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const { createServer } = require('../server');
const fx = require('./fixtures/make-fixture');

const shotDir = process.env.SCREENSHOT_DIR || os.tmpdir();
const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? '✔' : '✖'} ${msg}`);
  if (!cond) failures.push(msg);
};

async function shot(win, name) {
  // Hidden windows don't repaint on their own: force a fresh frame first.
  win.webContents.invalidate();
  await new Promise((r) => setTimeout(r, 1500));
  const img = await win.webContents.capturePage();
  const file = path.join(shotDir, `pdfc-${name}.png`);
  fs.writeFileSync(file, img.toPNG());
  console.log(`  screenshot: ${file}`);
}

/** Run code in the page. `fn` is serialised, so it must be self-contained. */
const page = (win, fn, ...args) =>
  win.webContents.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`);

async function waitFor(win, fn, timeoutMs = 60000, ...args) {
  const start = Date.now();
  for (;;) {
    const v = await page(win, fn, ...args);
    if (v) return v;
    if (Date.now() - start > timeoutMs) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function run() {
  const server = await createServer({ port: 0 });
  const win = new BrowserWindow({
    width: 1100, height: 1300, show: false, paintWhenInitiallyHidden: true,
    webPreferences: { plugins: true, backgroundThrottling: false },
  });
  const consoleErrors = [];
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 3) consoleErrors.push(e.message);
  });
  await win.loadURL(server.url);

  const files = [
    ['photo.pdf', await fx.makeImagePdf()],
    ['slides.pdf', await fx.makeDuplicatePdf()],
    ['notes.pdf', await fx.makeTextPdf()],
  ].map(([name, buf]) => [name, buf.toString('base64')]);

  // Drop the files on the drop zone, like a user would.
  await page(win, (list) => {
    const dt = new DataTransfer();
    for (const [name, b64] of list) {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      dt.items.add(new File([bytes], name, { type: 'application/pdf' }));
    }
    document.getElementById('drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
  }, files);

  const before = await page(win, () => ({
    rows: document.querySelectorAll('.file').length,
    button: document.querySelector('#go .label').textContent,
    estFinal: document.getElementById('estFinal').textContent,
    info: document.getElementById('targetInfo').textContent,
  }));
  check(before.rows === 3, `3 files listed (got ${before.rows})`);
  check(before.button === 'Compress 3 files', `button says "${before.button}"`);
  check(/MB|KB/.test(before.estFinal), `estimate shows size after compression: ${before.estFinal}`);
  await shot(win, '1-files-added');

  // Set 50% and compress.
  await page(win, () => {
    const n = document.getElementById('percentNum');
    n.value = '50';
    n.dispatchEvent(new Event('input'));
    document.getElementById('go').click();
  });
  const sawProgress = await waitFor(win, () =>
    [...document.querySelectorAll('.bar')].some((b) => !b.hidden && b.querySelector('.bar-fill').style.width !== '0%'), 20000);
  check(!!sawProgress, 'progress bar moves');

  const finished = await waitFor(win, () => {
    const badges = [...document.querySelectorAll('.file .badge')].map((b) => b.className);
    return badges.every((c) => /done|warn|error/.test(c)) ? badges : null;
  }, 90000);
  check(!!finished, 'all files finished');

  const results = await page(win, () =>
    [...document.querySelectorAll('.file')].map((li) => ({
      name: li.querySelector('.file-name').textContent,
      badge: li.querySelector('.badge').textContent,
      final: li.querySelector('.r-final').textContent,
      target: li.querySelector('.r-target').textContent,
      summary: li.querySelector('.r-summary').textContent,
      warn: li.querySelector('.note-warn').hidden ? '' : li.querySelector('.note-warn').textContent,
      download: li.querySelector('.download-btn').getAttribute('href'),
    })));
  for (const r of results) console.log(`  ${r.name}: ${r.badge}, target ${r.target}, final ${r.final}. ${r.summary}${r.warn ? ' WARN: ' + r.warn : ''}`);
  check(results[0].badge === 'Done' && /quality/.test(results[0].summary), 'photo.pdf done via image pass');
  check(results[1].badge === 'Done' && /duplicate/.test(results[1].summary), 'slides.pdf done, duplicates reported');
  check(results[2].badge === 'Partly reduced' && results[2].warn.length > 0, 'notes.pdf (text only) shows a not-met warning');
  check(results.every((r) => /^\/api\/jobs\/.+\/download$/.test(r.download)), 'download links set');

  const zipVisible = await page(win, () => !document.getElementById('zipAll').hidden && document.getElementById('zipAll').textContent);
  check(!!zipVisible, `ZIP button visible: ${zipVisible}`);
  const zipBytes = await page(win, async () => {
    const ids = [...document.querySelectorAll('.download-btn')].map((a) => a.getAttribute('href').split('/')[3]);
    const res = await fetch(`/api/zip?ids=${ids.join(',')}`);
    return res.ok ? (await res.arrayBuffer()).byteLength : 0;
  });
  check(zipBytes > 0, `ZIP download works (${zipBytes} bytes)`);
  await shot(win, '2-results');

  // Preview
  await page(win, () => document.querySelector('.preview-btn').click());
  const pv = await page(win, () => ({
    visible: !document.getElementById('preview').hidden,
    orig: document.getElementById('pvOrig').src,
    comp: document.getElementById('pvNew').src,
    label: document.getElementById('pvNewSize').textContent,
  }));
  check(pv.visible && pv.orig.startsWith('blob:') && /inline=1/.test(pv.comp), 'preview opens with both PDFs');
  await new Promise((r) => setTimeout(r, 2500)); // let the PDF viewer render
  await shot(win, '3-preview');
  await page(win, () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  check(await page(win, () => document.getElementById('preview').hidden), 'Escape closes the preview');

  // Target-size mode with a fresh file.
  await page(win, () => {
    document.querySelectorAll('.file .remove').forEach((b) => b.click());
    document.getElementById('modeSize').click();
    const unit = document.getElementById('targetUnit');
    unit.value = '1024'; // KB
    unit.dispatchEvent(new Event('change'));
    const t = document.getElementById('targetMB');
    t.value = '600';
    t.dispatchEvent(new Event('input'));
  });
  await page(win, (list) => {
    const dt = new DataTransfer();
    const [name, b64] = list[0];
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: 'application/pdf' }));
    document.getElementById('drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
  }, files);
  const sizeInfo = await page(win, () => document.getElementById('targetInfo').textContent);
  check(/smaller/.test(sizeInfo), `size mode estimate: ${sizeInfo}`);
  await shot(win, '4-size-mode');
  await page(win, () => document.getElementById('go').click());
  const sizeDone = await waitFor(win, () => {
    const li = document.querySelector('.file');
    return li && /done|warn|error/.test(li.querySelector('.badge').className) && li.querySelector('.r-final').textContent;
  }, 60000);
  const toBytes = (t) => parseFloat(t) * ({ B: 1, KB: 1024, MB: 1024 * 1024 }[t.split(' ')[1]] || NaN);
  check(!!sizeDone && toBytes(sizeDone) <= 600 * 1024, `size mode (KB unit) result ≤ 600 KB: ${sizeDone}`);

  // ---- Compress again after a result ----
  const setTarget = (kb) => page(win, (v) => {
    const t = document.getElementById('targetMB');
    t.value = String(v);
    t.dispatchEvent(new Event('input'));
  }, kb);
  const btn = await page(win, () => ({ disabled: document.getElementById('go').disabled, label: document.querySelector('#go .label').textContent }));
  check(!btn.disabled && btn.label === 'Compress again', `button enabled after a result: "${btn.label}"`);

  await setTarget(400);
  const jobBefore = await page(win, () => document.querySelector('.download-btn').getAttribute('href'));
  await page(win, () => document.getElementById('go').click());
  const dlg = await page(win, () => ({ open: !document.getElementById('confirm').hidden, text: document.getElementById('confirmText').textContent, newHidden: document.getElementById('confirmNew').hidden }));
  check(dlg.open && /lost/.test(dlg.text) && dlg.newHidden, `"Compress again?" popup shown: ${dlg.text}`);
  await shot(win, '5-confirm');
  await page(win, () => document.getElementById('confirmCancel').click());
  const afterCancel = await page(win, () => ({
    open: !document.getElementById('confirm').hidden,
    href: document.querySelector('.download-btn').getAttribute('href'),
    badge: document.querySelector('.file .badge').textContent,
  }));
  check(!afterCancel.open && afterCancel.href === jobBefore && afterCancel.badge === 'Done', 'Cancel keeps the existing result');

  await page(win, () => document.getElementById('go').click());
  await page(win, () => document.getElementById('confirmAll').click());
  const again = await waitFor(win, () => {
    const li = document.querySelector('.file');
    const href = li.querySelector('.download-btn').getAttribute('href');
    return /done|warn|error/.test(li.querySelector('.badge').className) && !li.querySelector('.result').hidden && href
      ? { final: li.querySelector('.r-final').textContent, target: li.querySelector('.r-target').textContent, href } : null;
  }, 60000);
  check(!!again && again.href !== jobBefore && toBytes(again.final) <= 400 * 1024,
    `compress again with new target: target ${again && again.target}, final ${again && again.final}`);

  // Nothing generated (file already small enough) -> no popup.
  await setTarget(5000);
  await page(win, () => document.getElementById('go').click());
  await page(win, () => document.getElementById('confirmAll').click()); // there IS a real result from before
  const skipped = await waitFor(win, () => document.querySelector('.file .badge').textContent === 'Already small enough', 10000);
  check(!!skipped, 'file under target is marked "Already small enough"');
  await setTarget(500);
  await page(win, () => document.getElementById('go').click());
  const noPopup = await page(win, () => document.getElementById('confirm').hidden);
  check(noPopup, 'no popup when previous run generated nothing');
  const rerun = await waitFor(win, () => {
    const li = document.querySelector('.file');
    return !li.querySelector('.result').hidden && li.querySelector('.r-final').textContent;
  }, 60000);
  check(!!rerun && toBytes(rerun) <= 500 * 1024, `re-run without popup: ${rerun}`);

  // A new file added after a run -> popup offers "Only new files", old result is kept.
  const keptHref = await page(win, () => document.querySelector('.download-btn').getAttribute('href'));
  await page(win, (list) => {
    const dt = new DataTransfer();
    const [, b64] = list[1];
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'new-slides.pdf', { type: 'application/pdf' }));
    document.getElementById('drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
  }, files);
  await page(win, () => document.getElementById('go').click());
  const newBtn = await page(win, () => !document.getElementById('confirmNew').hidden && document.getElementById('confirmNew').textContent);
  check(newBtn === 'Only new files (1)', `popup offers: ${newBtn}`);
  await page(win, () => document.getElementById('confirmNew').click());
  const onlyNew = await waitFor(win, () => {
    const rows = [...document.querySelectorAll('.file')];
    return rows.length === 2 && !rows[1].querySelector('.result').hidden
      ? rows.map((li) => li.querySelector('.download-btn').getAttribute('href')) : null;
  }, 60000);
  check(!!onlyNew && onlyNew[0] === keptHref && onlyNew[1] !== keptHref, 'only the new file was compressed; old result kept');

  check(consoleErrors.length === 0, `no console errors${consoleErrors.length ? ': ' + consoleErrors.join(' | ') : ''}`);

  win.destroy();
  await server.close();
}

app.whenReady()
  .then(run)
  .catch((err) => failures.push(err.stack))
  .finally(() => {
    console.log(failures.length ? `\nUI SMOKE FAILED (${failures.length})` : '\nUI SMOKE PASSED');
    app.exit(failures.length ? 1 : 0);
  });
