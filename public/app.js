'use strict';

const $ = (id) => document.getElementById(id);
const MB = 1024 * 1024;
const MAX_FILES = 20;

const state = {
  mode: 'percent', // 'percent' | 'size'
  items: [], // { key, file, status, jobId, result, el, source }
  busy: false,
};

// ---------- helpers ----------

function fmt(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(2)} MB`;
}

const percent = () => Math.min(90, Math.max(1, Math.round(Number($('percentNum').value) || 1)));
const unitBytes = () => Number($('targetUnit').value) || MB;
const unitName = () => $('targetUnit').selectedOptions[0].textContent;
const targetBytes = () => Math.floor((Number($('targetMB').value) || 0) * unitBytes());

/** Target size for one file under the current settings. */
function targetFor(size) {
  return state.mode === 'percent' ? Math.floor(size * (1 - percent() / 100)) : targetBytes();
}

function showError(msg) {
  $('error').textContent = msg;
  $('error').hidden = !msg;
}

// ---------- estimate box ----------

function updateEstimate() {
  const pending = state.items.filter((i) => i.status === 'ready');
  const list = pending.length ? pending : state.items;
  const info = $('targetInfo');
  if (!list.length) {
    $('estOrig').textContent = '—';
    $('estFinal').textContent = '—';
    info.textContent = 'Select a file to see the size after compression.';
    return;
  }
  const total = list.reduce((n, i) => n + i.file.size, 0);
  const many = list.length > 1;
  $('estOrigLabel').textContent = many ? `Current size (${list.length} files)` : 'Current size';
  $('estFinalLabel').textContent = many ? 'Total after compression' : 'Size after compression';
  $('estOrig').textContent = fmt(total);

  if (state.mode === 'percent') {
    const after = list.reduce((n, i) => n + targetFor(i.file.size), 0);
    $('estFinal').textContent = fmt(after);
    info.textContent = `${percent()}% smaller: the final PDF${many ? 's' : ''} will be at most ${fmt(after)}${many ? ' in total' : ''}, saving about ${fmt(total - after)}.`;
  } else {
    const t = targetBytes();
    const after = list.reduce((n, i) => n + Math.min(i.file.size, t), 0);
    $('estFinal').textContent = t > 0 ? fmt(after) : '—';
    if (!t) info.textContent = `Enter a target size in ${unitName()}.`;
    else if (!many) {
      const f = list[0].file;
      info.textContent = t >= f.size
        ? `This file is already smaller than ${fmt(t)}, so there's nothing to do.`
        : `≈ ${Math.round((1 - t / f.size) * 100)}% smaller: the final PDF will be at most ${fmt(t)}.`;
    } else {
      const under = list.filter((i) => i.file.size <= t).length;
      info.textContent = `Each file will be at most ${fmt(t)}.` + (under ? ` ${under} file${under > 1 ? 's are' : ' is'} already under that and will be skipped.` : '');
    }
  }
}

// ---------- file list ----------

function addFiles(fileList) {
  showError('');
  const files = [...fileList];
  const pdfs = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (pdfs.length < files.length) showError('Only PDF files can be compressed; other files were ignored.');
  for (const file of pdfs) {
    if (state.items.length >= MAX_FILES) {
      showError(`You can add up to ${MAX_FILES} files at once.`);
      break;
    }
    if (file.size > 100 * MB) {
      showError(`${file.name} is larger than 100 MB and was skipped.`);
      continue;
    }
    const item = { key: crypto.randomUUID(), file, status: 'ready', jobId: null, result: null };
    item.el = renderRow(item);
    $('files').appendChild(item.el);
    state.items.push(item);
  }
  refresh();
}

function renderRow(item) {
  const el = $('fileRow').content.firstElementChild.cloneNode(true);
  el.querySelector('.file-name').textContent = item.file.name;
  el.querySelector('.file-name').title = item.file.name;
  el.querySelector('.file-size').textContent = fmt(item.file.size);
  el.querySelector('.remove').addEventListener('click', () => removeItem(item));
  el.querySelector('.preview-btn').addEventListener('click', () => openPreview(item));
  item.el = el;
  setStatus(item, 'ready', 'Ready');
  return el;
}

function removeItem(item) {
  if (item.source) item.source.close();
  item.el.remove();
  state.items = state.items.filter((i) => i !== item);
  refresh();
}

function setStatus(item, status, label, cls = status) {
  item.status = status;
  const badge = item.el.querySelector('.badge');
  badge.textContent = label;
  badge.className = `badge ${cls}`;
  item.el.querySelector('.remove').hidden = status === 'queued' || status === 'running';
}

function setProgress(item, fraction, message) {
  const bar = item.el.querySelector('.bar');
  bar.hidden = false;
  item.el.querySelector('.bar-fill').style.width = `${Math.round(fraction * 100)}%`;
  const msg = item.el.querySelector('.msg');
  msg.classList.remove('err');
  msg.textContent = message || '';
}

function refresh() {
  const total = state.items.length;
  const ready = state.items.filter((i) => i.status === 'ready').length;
  const finished = total - ready;
  const go = $('go');
  // Stays enabled after a run, so settings can be changed and files compressed again.
  go.disabled = state.busy || total === 0;
  go.querySelector('.label').textContent = state.busy
    ? 'Compressing…'
    : finished > 0
      ? (total > 1 ? `Compress again (${total} files)` : 'Compress again')
      : ready > 1 ? `Compress ${ready} files` : 'Compress';
  go.querySelector('.spinner').hidden = !state.busy;
  const done = state.items.filter((i) => i.status === 'done' && i.jobId);
  $('zipAll').hidden = done.length < 2;
  $('zipAll').textContent = `Download all (${done.length} files, ZIP)`;
  updateEstimate();
}

// ---------- compression ----------

/** Put a finished file back to "Ready", discarding its previous result. */
function resetItem(item) {
  if (item.source) item.source.close();
  item.source = null;
  item.jobId = null;
  item.result = null;
  item.el.querySelector('.result').hidden = true;
  item.el.querySelector('.bar').hidden = true;
  const msg = item.el.querySelector('.msg');
  msg.textContent = '';
  msg.classList.remove('err');
  setStatus(item, 'ready', 'Ready');
}

/**
 * "Compress again?" dialog. Resolves to 'all', 'new' or 'cancel'.
 * @param {number} generated  files that currently have a downloadable result
 * @param {number} fresh      files added since the last run (still "Ready")
 */
function confirmRecompress(generated, fresh) {
  return new Promise((resolve) => {
    const dlg = $('confirm');
    const files = (n) => `${n} file${n === 1 ? '' : 's'}`;
    $('confirmText').textContent =
      `${files(generated)} already ${generated === 1 ? 'has' : 'have'} a compressed result. ` +
      'Compressing again with the current settings will replace it, and the current results will be lost. ' +
      'Download them first if you want to keep them.';
    $('confirmNew').hidden = fresh === 0;
    $('confirmNew').textContent = `Only new files (${fresh})`;
    dlg.hidden = false;
    $('confirmAll').focus();

    const done = (choice) => {
      dlg.hidden = true;
      $('confirmAll').removeEventListener('click', onAll);
      $('confirmNew').removeEventListener('click', onNew);
      $('confirmCancel').removeEventListener('click', onCancel);
      dlg.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey, true);
      $('go').focus();
      resolve(choice);
    };
    const onAll = () => done('all');
    const onNew = () => done('new');
    const onCancel = () => done('cancel');
    const onBackdrop = (e) => { if (e.target === dlg) done('cancel'); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done('cancel'); } };
    $('confirmAll').addEventListener('click', onAll);
    $('confirmNew').addEventListener('click', onNew);
    $('confirmCancel').addEventListener('click', onCancel);
    dlg.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey, true);
  });
}

async function compressAll() {
  showError('');
  if (state.busy) return;

  // Files from a previous run. Only ask before discarding if at least one of
  // them really produced a compressed file (Done / Partly reduced); failed or
  // "already small enough" files have nothing to lose.
  const finished = state.items.filter((i) => i.status !== 'ready');
  if (finished.length) {
    const generated = finished.filter((i) => i.status === 'done' && i.jobId).length;
    const fresh = state.items.length - finished.length;
    const choice = generated ? await confirmRecompress(generated, fresh) : 'all';
    if (choice === 'cancel') return;
    if (choice === 'all') finished.forEach(resetItem);
  }

  let ready = state.items.filter((i) => i.status === 'ready');
  if (!ready.length) return refresh();

  if (state.mode === 'size') {
    const t = targetBytes();
    if (!t) return showError(`Please enter a target size in ${unitName()}.`);
    for (const item of ready.filter((i) => i.file.size <= t)) {
      setStatus(item, 'skipped', 'Already small enough', 'done');
      item.el.querySelector('.msg').textContent = `Already ${fmt(item.file.size)}, which is under the ${fmt(t)} target. Nothing to do.`;
    }
    ready = ready.filter((i) => i.file.size > t);
    if (!ready.length) return refresh();
  }

  const body = new FormData();
  for (const item of ready) body.append('files', item.file, item.file.name);
  body.append('mode', state.mode);
  body.append('percent', String(percent()));
  body.append('targetMB', String(targetBytes() / MB)); // server takes MB; convert from the chosen unit
  body.append('minQuality', $('minQuality').value);
  body.append('minDpi', $('minDpi').value);

  state.busy = true;
  ready.forEach((item) => {
    setStatus(item, 'queued', 'Queued');
    setProgress(item, 0, 'Uploading…');
    item.target = targetFor(item.file.size);
  });
  refresh();

  try {
    const res = await fetch('/api/jobs', { method: 'POST', body });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status}).`);
    json.forEach((job, n) => {
      const item = ready[n];
      item.jobId = job.id;
      setProgress(item, 0, 'Waiting in queue…');
      listen(item);
    });
  } catch (err) {
    ready.forEach((item) => {
      setStatus(item, 'ready', 'Ready');
      item.el.querySelector('.bar').hidden = true;
      item.el.querySelector('.msg').textContent = '';
    });
    showError(err.message);
    state.busy = false;
    refresh();
  }
}

function listen(item) {
  const es = new EventSource(`/api/jobs/${item.jobId}/events`);
  item.source = es;
  es.addEventListener('progress', (e) => {
    const p = JSON.parse(e.data);
    if (p.stage !== 'queued') setStatus(item, 'running', 'Compressing');
    setProgress(item, p.fraction || 0, p.message);
  });
  es.addEventListener('done', (e) => {
    es.close();
    showResult(item, JSON.parse(e.data));
    finishOne();
  });
  es.addEventListener('error', (e) => {
    // Either a server-sent "error" event (with data) or a connection problem.
    es.close();
    let msg = 'Lost connection to the compressor.';
    try { msg = JSON.parse(e.data).error || msg; } catch { /* connection error */ }
    setStatus(item, 'error', 'Failed');
    item.el.querySelector('.bar').hidden = true;
    const el = item.el.querySelector('.msg');
    el.textContent = msg;
    el.classList.add('err');
    finishOne();
  });
}

function finishOne() {
  state.busy = state.items.some((i) => i.status === 'queued' || i.status === 'running');
  refresh();
}

function showResult(item, r) {
  item.result = r;
  setStatus(item, 'done', r.targetMet ? 'Done' : 'Partly reduced', r.targetMet ? 'done' : 'warn');
  item.el.querySelector('.bar').hidden = true;
  item.el.querySelector('.msg').textContent = '';
  const box = item.el.querySelector('.result');
  box.hidden = false;
  box.querySelector('.r-orig').textContent = fmt(r.originalSize);
  box.querySelector('.r-target').textContent = fmt(r.targetSize);
  box.querySelector('.r-final').textContent = fmt(r.finalSize);

  let how;
  if (r.level === 'lossless') how = 'using lossless optimization only (no visual change)';
  else if (r.level === 'original') how = 'the original file was already as small as it can safely get';
  else {
    const [, q, s] = /^q(\d+)@(\d+)%$/.exec(r.level) || [];
    how = `by re-encoding ${r.imagesChanged} image${r.imagesChanged === 1 ? '' : 's'} at JPEG quality ${q}` +
      (s !== '100' ? ` and ${s}% resolution` : '') + '. Text and vectors are untouched';
  }
  const extras = [];
  if (r.duplicatesRemoved) extras.push(`${r.duplicatesRemoved} duplicate object${r.duplicatesRemoved > 1 ? 's' : ''} merged`);
  if (r.imagesSkipped) extras.push(`${r.imagesSkipped} image${r.imagesSkipped > 1 ? 's' : ''} in an unsupported format left as-is`);
  box.querySelector('.r-summary').textContent =
    `Reduced by ${r.achievedPercent}% (requested ${r.requestedPercent}%), ${how}.` + (extras.length ? ` ${extras.join('; ')}.` : '');

  const warn = box.querySelector('.note-warn');
  const notes = [];
  if (r.timedOut) notes.push('Compression took too long and was stopped early, so this is the best result found in time.');
  if (!r.targetMet) {
    notes.push(`Reached ${r.achievedPercent}% of the requested ${r.requestedPercent}%. Going further would mean degrading text, fonts or vector graphics, or pushing images past your quality limits, so compression stopped here.`);
  }
  warn.textContent = notes.join(' ');
  warn.hidden = !notes.length;

  const dl = box.querySelector('.download-btn');
  dl.href = `/api/jobs/${item.jobId}/download`;
  dl.download = item.file.name.replace(/\.pdf$/i, '') + '-compressed.pdf';
}

// ---------- preview ----------

let previewUrl = null;
function openPreview(item) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(item.file);
  $('previewTitle').textContent = item.file.name;
  $('pvOrigSize').textContent = fmt(item.result.originalSize);
  $('pvNewSize').textContent = `${fmt(item.result.finalSize)} (−${item.result.achievedPercent}%)`;
  $('pvOrig').src = previewUrl;
  $('pvNew').src = `/api/jobs/${item.jobId}/download?inline=1`;
  $('preview').hidden = false;
  $('previewClose').focus();
}
function closePreview() {
  $('preview').hidden = true;
  $('pvOrig').src = 'about:blank';
  $('pvNew').src = 'about:blank';
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
}
$('previewClose').addEventListener('click', closePreview);
$('preview').addEventListener('click', (e) => { if (e.target === $('preview')) closePreview(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('preview').hidden) closePreview(); });

// ---------- wiring ----------

function setMode(mode) {
  state.mode = mode;
  $('modePercent').classList.toggle('active', mode === 'percent');
  $('modeSize').classList.toggle('active', mode === 'size');
  $('modePercent').setAttribute('aria-selected', String(mode === 'percent'));
  $('modeSize').setAttribute('aria-selected', String(mode === 'size'));
  $('panelPercent').hidden = mode !== 'percent';
  $('panelSize').hidden = mode !== 'size';
  updateEstimate();
}
$('modePercent').addEventListener('click', () => setMode('percent'));
$('modeSize').addEventListener('click', () => setMode('size'));

$('percentRange').addEventListener('input', () => { $('percentNum').value = $('percentRange').value; updateEstimate(); });
$('percentNum').addEventListener('input', () => { $('percentRange').value = percent(); updateEstimate(); });
$('percentNum').addEventListener('change', () => { $('percentNum').value = percent(); });
$('targetMB').addEventListener('input', updateEstimate);
$('targetUnit').addEventListener('change', () => {
  // Sensible step for the arrows: 50 KB, 0.1 MB, 0.01 GB.
  $('targetMB').step = { KB: '50', MB: '0.1', GB: '0.01' }[unitName()];
  updateEstimate();
});

const fileInput = $('file');
const drop = $('drop');
fileInput.addEventListener('change', () => { addFiles(fileInput.files); fileInput.value = ''; });
['dragenter', 'dragover'].forEach((ev) =>
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) =>
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));

$('go').addEventListener('click', compressAll);
$('zipAll').addEventListener('click', () => {
  const ids = state.items.filter((i) => i.status === 'done' && i.jobId).map((i) => i.jobId);
  window.location.href = `/api/zip?ids=${ids.join(',')}`;
});

refresh();
