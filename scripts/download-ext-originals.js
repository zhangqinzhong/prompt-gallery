#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'images', 'opennana-originals');
const META_PATH = path.join(OUT_DIR, '_meta.json');
const FAIL_PATH = path.join(OUT_DIR, '_failed.json');
const CONCURRENCY = Number(process.env.CONCURRENCY || 20);
const TIMEOUT_MS = 25000;
const MAX_RETRIES = 4;

fs.mkdirSync(OUT_DIR, { recursive: true });

function detectImage(buf) {
  if (!buf || buf.length < 16) return null;
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let w = 0, h = 0;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (i + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (i + 7 <= buf.length) {
          h = buf.readUInt16BE(i + 3);
          w = buf.readUInt16BE(i + 5);
        }
        break;
      }
      i += segLen;
    }
    return { ext: '.jpg', width: w, height: h };
  }
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
    const h = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
    return { ext: '.png', width: w, height: h };
  }
  // WebP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    let w = 0, h = 0;
    if (chunk === 'VP8X' && buf.length >= 30) {
      w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      w = buf.readUInt16LE(26) & 0x3fff;
      h = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
      w = 1 + (b0 | ((b1 & 0x3f) << 8));
      h = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    }
    return { ext: '.webp', width: w, height: h };
  }
  // GIF
  if (buf.toString('ascii', 0, 4) === 'GIF8' && buf.length >= 10) {
    return { ext: '.gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // AVIF / HEIC
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    return { ext: brand.includes('avif') ? '.avif' : '.heic', width: 0, height: 0 };
  }
  return null;
}

async function fetchBuffer(url) {
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: ac.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
      });
      clearTimeout(timer);
      if (!res.ok) {
        lastErr = new Error('HTTP ' + res.status);
        if (res.status === 404 || res.status === 410) break;
      } else {
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        const info = detectImage(buf);
        if (info) return { buf, info };
        lastErr = new Error('Invalid image magic');
      }
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
    }
    if (attempt < MAX_RETRIES) {
      await new Promise((r) => setTimeout(r, 400 * attempt * attempt));
    }
  }
  throw lastErr || new Error('Download failed');
}

async function main() {
  const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'opennana', 'index.json'), 'utf8'));
  const works = idx.parts.flatMap((p) =>
    JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'opennana', p.file), 'utf8'))
  );

  let meta = {};
  if (fs.existsSync(META_PATH)) {
    try { meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8')); } catch { meta = {}; }
  }

  // Check existing files on disk for instant resume
  const existingFiles = new Set(fs.readdirSync(OUT_DIR));
  const queue = [];
  let skipped = 0;

  for (const w of works) {
    const m = meta[w.id];
    if (m && m.file && existingFiles.has(m.file)) {
      skipped++;
      continue;
    }
    // Check if file exists even without _meta.json entry
    let found = null;
    for (const ext of ['.jpg', '.png', '.webp', '.gif', '.avif']) {
      const fn = w.id + ext;
      if (existingFiles.has(fn)) {
        const buf = fs.readFileSync(path.join(OUT_DIR, fn));
        const info = detectImage(buf);
        if (info) {
          meta[w.id] = { file: fn, ext: info.ext, width: info.width, height: info.height, bytes: buf.length };
          found = fn;
          break;
        }
      }
    }
    if (found) { skipped++; continue; }
    queue.push(w);
  }

  console.log(`Total works: ${works.length} | Already downloaded: ${skipped} | Remaining: ${queue.length} | Concurrency: ${CONCURRENCY}`);

  let cursor = 0;
  let downloaded = 0;
  let fallbackUsed = 0;
  let totalBytes = Object.values(meta).reduce((a, b) => a + (b.bytes || 0), 0);
  const failed = [];
  const t0 = Date.now();

  function saveProgress() {
    fs.writeFileSync(META_PATH, JSON.stringify(meta));
    fs.writeFileSync(FAIL_PATH, JSON.stringify(failed, null, 2));
  }

  async function worker() {
    while (true) {
      const idxNow = cursor++;
      if (idxNow >= queue.length) return;
      const w = queue[idxNow];
      let res = null;
      try {
        res = await fetchBuffer(w.image);
      } catch (e1) {
        if (w.thumb && w.thumb !== w.image && /^https?:\/\//i.test(w.thumb)) {
          try {
            res = await fetchBuffer(w.thumb);
            fallbackUsed++;
          } catch (e2) {
            failed.push({ id: w.id, seq: w.seq, image: w.image, thumb: w.thumb, err: String(e1.message || e1) + ' / ' + String(e2.message || e2) });
          }
        } else if (w.thumb && !/^https?:\/\//i.test(w.thumb)) {
          const localThumb = path.join(ROOT, w.thumb);
          if (fs.existsSync(localThumb)) {
            const buf = fs.readFileSync(localThumb);
            const info = detectImage(buf);
            if (info) { res = { buf, info }; fallbackUsed++; }
          }
          if (!res) failed.push({ id: w.id, seq: w.seq, image: w.image, err: String(e1.message || e1) });
        } else {
          failed.push({ id: w.id, seq: w.seq, image: w.image, err: String(e1.message || e1) });
        }
      }

      if (res) {
        const fn = w.id + res.info.ext;
        const tmp = path.join(OUT_DIR, fn + '.part');
        const dst = path.join(OUT_DIR, fn);
        fs.writeFileSync(tmp, res.buf);
        fs.renameSync(tmp, dst);
        meta[w.id] = {
          file: fn,
          ext: res.info.ext,
          width: res.info.width,
          height: res.info.height,
          bytes: res.buf.length,
        };
        totalBytes += res.buf.length;
        downloaded++;
      }

      const done = skipped + downloaded + failed.length;
      if ((downloaded + failed.length) % 1000 === 0 || done === works.length) {
        const elapsedSec = Math.max(1, (Date.now() - t0) / 1000);
        const rate = ((downloaded + failed.length) / elapsedSec).toFixed(1);
        const gb = (totalBytes / 1073741824).toFixed(2);
        const etaMin = rate > 0 ? ((works.length - done) / Number(rate) / 60).toFixed(1) : '?';
        console.log(`[${done}/${works.length}] ok=${skipped + downloaded} fail=${failed.length} fb=${fallbackUsed} size=${gb}GB rate=${rate}/s ETA=${etaMin}m`);
        saveProgress();
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  saveProgress();

  const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`FINISHED in ${totalSec}s | ok=${skipped + downloaded}/${works.length} | fallback=${fallbackUsed} | failed=${failed.length} | totalSize=${(totalBytes / 1073741824).toFixed(2)}GB`);
}

main().catch((err) => { console.error(err); process.exit(1); });
