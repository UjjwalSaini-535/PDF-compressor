#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { compressPdf } = require('../src/compressor');

const HELP = `
Compress PDFs to a target size. Text, fonts and vector graphics are never altered.

Usage:
  pdfcompress <file.pdf | folder> ... [options]

Options:
  -p, --percent <n>       Reduce each file by n percent (1-90)       [default: 30]
  -s, --size <size>       Instead, make each file at most this size, e.g. 2MB, 800KB
      --min-quality <n>   Never use JPEG quality below n (e.g. 70)
      --min-dpi <n>       Never reduce image resolution below n DPI (e.g. 150)
  -o, --out <dir>         Output folder [default: next to each input]
      --suffix <text>     Output file name suffix [default: -compressed]
  -h, --help              Show this help

Examples:
  pdfcompress report.pdf -p 40
  pdfcompress scans/ -s 2MB --min-dpi 150 -o compressed/
`;

function parseSize(text) {
  const m = /^\s*([\d.]+)\s*(b|kb|k|mb|m|gb|g)?\s*$/i.exec(String(text));
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  const unit = (m[2] || 'mb').toLowerCase()[0];
  return Math.floor(n * { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[unit]);
}

function fmt(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/** Expand folders into the PDFs they contain (non-recursive). */
function collectInputs(args) {
  const files = [];
  for (const arg of args) {
    const stat = fs.statSync(arg, { throwIfNoEntry: false });
    if (!stat) throw new Error(`Not found: ${arg}`);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(arg).sort()) {
        if (/\.pdf$/i.test(name) && !/-compressed\.pdf$/i.test(name)) files.push(path.join(arg, name));
      }
    } else {
      files.push(arg);
    }
  }
  return files;
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        percent: { type: 'string', short: 'p' },
        size: { type: 'string', short: 's' },
        'min-quality': { type: 'string' },
        'min-dpi': { type: 'string' },
        out: { type: 'string', short: 'o' },
        suffix: { type: 'string', default: '-compressed' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    console.error(`${err.message}\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0) {
    console.log(HELP);
    return values.help ? 0 : 2;
  }

  const options = {
    minQuality: values['min-quality'] ? Number(values['min-quality']) : 0,
    minDpi: values['min-dpi'] ? Number(values['min-dpi']) : 0,
  };
  if (values.size) {
    options.targetBytes = parseSize(values.size);
    if (!Number.isFinite(options.targetBytes)) {
      console.error(`Invalid --size "${values.size}". Use e.g. 2MB or 800KB.`);
      return 2;
    }
  } else {
    options.percent = values.percent ? Number(values.percent) : 30;
  }

  let inputs;
  try {
    inputs = collectInputs(positionals);
  } catch (err) {
    console.error(err.message);
    return 2;
  }
  if (!inputs.length) {
    console.error('No PDF files found.');
    return 2;
  }
  if (values.out) fs.mkdirSync(values.out, { recursive: true });

  let failures = 0;
  const nameWidth = Math.min(40, Math.max(...inputs.map((f) => path.basename(f).length)));
  for (const file of inputs) {
    const label = path.basename(file).padEnd(nameWidth);
    try {
      const input = fs.readFileSync(file);
      if (options.targetBytes && input.length <= options.targetBytes) {
        console.log(`${label}  ${fmt(input.length).padStart(10)}  already under target, skipped`);
        continue;
      }
      const r = await compressPdf(input, options);
      const outDir = values.out || path.dirname(file);
      const outFile = path.join(outDir, path.basename(file).replace(/\.pdf$/i, '') + values.suffix + '.pdf');
      fs.writeFileSync(outFile, r.buffer);
      const flags = [r.targetMet ? '' : 'TARGET NOT MET', r.timedOut ? 'TIMED OUT' : ''].filter(Boolean).join(', ');
      console.log(
        `${label}  ${fmt(r.originalSize).padStart(10)} -> ${fmt(r.finalSize).padStart(10)}  ` +
          `-${String(r.achievedPercent).padStart(4)}%  ${r.level.padEnd(9)}${flags ? '  ' + flags : ''}`
      );
    } catch (err) {
      failures++;
      console.error(`${label}  FAILED: ${err.message}`);
    }
  }
  return failures ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = { main, parseSize };
