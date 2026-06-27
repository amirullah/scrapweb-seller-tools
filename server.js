'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const {
  scrapeOrder, checkCdp, loadAccounts, resolveAccount,
  addAccount, removeAccount, launchVivaldi, findVivaldi, getSellers, setWindowState,
} = require('./scraper');

const app = express();
app.use(express.json({ limit: '4mb' }));
// Jangan cache HTML — agar perbaikan UI selalu termuat fresh (cegah tampilan basi)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  },
}));

// ── Persistent bulk-job state ────────────────────────────────────────────────
const DATA_DIR = path.join(__dirname, 'data');
const BULK_JOB_FILE = path.join(DATA_DIR, 'bulk-job.json');

// Set order_sn yang sudah tersimpan di folder data/
function loadScrapedSet() {
  const done = new Set();
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = f.match(/^(?:shopee-order|order)-([A-Za-z0-9]+)-/);
      if (m) done.add(m[1]);
    }
  } catch (_) {}
  return done;
}

// Baca job terakhir dari file
function loadBulkJobFile() {
  try {
    const j = JSON.parse(fs.readFileSync(BULK_JOB_FILE, 'utf8'));
    if (!j || !Array.isArray(j.orders)) return null;
    j.sseClients = [];
    j.running = false; // restart = tidak ada yang sedang berjalan
    return j;
  } catch (_) { return null; }
}

// Tulis state job ke file (tanpa sseClients)
function saveBulkJobFile(job) {
  try {
    const { sseClients, ...data } = job;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BULK_JOB_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {}
}

let activeBulkJob = loadBulkJobFile(); // null atau job dari sesi sebelumnya

// Port dari cdpUrl, untuk pesan error yang jelas.
function portOf(cdpUrl) {
  const m = String(cdpUrl || '').match(/:(\d+)/);
  return m ? m[1] : '9222';
}

// Daftar akun (tanpa membocorkan path profil ke front-end).
app.get('/api/accounts', (req, res) => {
  const accounts = loadAccounts().map((a) => ({ id: a.id, label: a.label, platform: a.platform || 'tokopedia', sellerId: a.sellerId || null }));
  res.json({ accounts, vivaldiFound: !!findVivaldi() });
});

// Tambah akun baru (port & profil otomatis). Login dilakukan dari web (launch + cek).
app.post('/api/account/add', (req, res) => {
  const label = (req.body && req.body.label || '').trim();
  const platform = (req.body && req.body.platform || '').trim();
  if (!label) return res.status(400).json({ ok: false, error: 'Nama akun wajib diisi.' });
  try {
    const rec = addAccount({ label, platform });
    res.json({ ok: true, account: { id: rec.id, label: rec.label, port: rec.port, platform: rec.platform } });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Hapus akun dari accounts.json (tidak menghapus folder profil/sesi).
app.post('/api/account/remove', (req, res) => {
  const id = (req.body && req.body.id) || '';
  if (!id) return res.status(400).json({ ok: false, error: 'id wajib.' });
  try {
    removeAccount(id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Luncurkan jendela Vivaldi untuk akun -> langsung ke halaman login/dashboard Tokopedia.
app.post('/api/account/launch', async (req, res) => {
  const account = (req.body && req.body.account) || null;
  let cdpUrl;
  try { cdpUrl = resolveAccount(account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL' }); }

  // Bila instance akun sudah jalan, tampilkan jendelanya (restore dari minimized) untuk login.
  const cdp = await checkCdp(cdpUrl);
  if (cdp.ok) {
    try { await setWindowState(cdpUrl, 'normal'); } catch (_) {}
    return res.json({ ok: true, alreadyRunning: true, message: 'Browser akun ini sudah berjalan — jendela ditampilkan.' });
  }

  if (!findVivaldi()) {
    return res.status(500).json({ ok: false, error: 'VIVALDI_NOT_FOUND',
      message: 'vivaldi.exe tidak ditemukan. Set VIVALDI_PATH atau pastikan Vivaldi terpasang.' });
  }
  try {
    const info = launchVivaldi(account);
    res.json({ ok: true, alreadyRunning: false, port: info.port,
      message: `Jendela Vivaldi dibuka (port ${info.port}). Silakan login Tokopedia di jendela itu, lalu klik "Cek Login".` });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Sembunyikan (minimize) / tampilkan (normal) jendela akun.
app.post('/api/account/window', async (req, res) => {
  const account = (req.body && req.body.account) || null;
  const state = (req.body && req.body.state) === 'normal' ? 'normal' : 'minimized';
  let cdpUrl;
  try { cdpUrl = resolveAccount(account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL' }); }
  const cdp = await checkCdp(cdpUrl);
  if (!cdp.ok) return res.json({ ok: false, message: 'Browser akun belum berjalan.' });
  try {
    await setWindowState(cdpUrl, state);
    res.json({ ok: true, state });
  } catch (e) {
    res.json({ ok: false, message: e.message });
  }
});

// Cek status sesi login akun (navigasi dashboard, tangkap get_all_sellers).
app.get('/api/account/session', async (req, res) => {
  const account = req.query.account || null;
  let cdpUrl;
  try { cdpUrl = resolveAccount(account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL' }); }

  const cdp = await checkCdp(cdpUrl);
  if (!cdp.ok) {
    return res.json({ ok: true, running: false, loggedIn: false,
      message: `Browser akun belum berjalan (port ${portOf(cdpUrl)}). Klik "Buka & Login" dulu.` });
  }
  try {
    const { loggedIn, shops } = await getSellers(cdpUrl);
    res.json({ ok: true, running: true, loggedIn, shops });
  } catch (e) {
    const msg = e.message === 'NO_HTTP_TAB'
      ? 'Tidak ada tab terbuka di jendela Vivaldi akun ini.' : (e.message || String(e));
    res.json({ ok: true, running: true, loggedIn: false, message: msg });
  }
});

// Cek status: apakah Vivaldi mode debug sudah jalan?
// ?account=ID -> cek satu akun. ?all=1 -> cek semua akun sekaligus.
app.get('/api/health', async (req, res) => {
  if (req.query.all) {
    const list = loadAccounts();
    if (!list.length) {
      const cdp = await checkCdp();
      return res.json({ server: true, accounts: [{ id: null, label: 'Default', cdp }] });
    }
    const accounts = [];
    for (const a of list) {
      const cdp = await checkCdp(a.cdpUrl);
      accounts.push({ id: a.id, label: a.label, cdp });
    }
    return res.json({ server: true, accounts });
  }
  let cdpUrl;
  try { cdpUrl = resolveAccount(req.query.account || null).cdpUrl; }
  catch (e) { return res.status(400).json({ server: true, error: 'AKUN_TIDAK_DIKENAL' }); }
  const cdp = await checkCdp(cdpUrl);
  res.json({ server: true, account: req.query.account || null, cdp });
});

// Endpoint utama: scraping satu order.
app.post('/api/scrape', async (req, res) => {
  const input = (req.body && req.body.order) || '';
  const account = (req.body && req.body.account) || null;
  if (!input) {
    return res.status(400).json({ ok: false, error: 'Nomor order / URL wajib diisi.' });
  }

  let cdpUrl;
  try { cdpUrl = resolveAccount(account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL', message: 'Akun tidak dikenal di accounts.json.' }); }

  const cdp = await checkCdp(cdpUrl);
  if (!cdp.ok) {
    return res.status(503).json({
      ok: false,
      error: 'CDP_UNREACHABLE',
      message:
        `Tidak bisa terhubung ke Vivaldi (port ${portOf(cdpUrl)}${account ? ', akun "' + account + '"' : ''}). Jalankan dulu "start-vivaldi-debug.bat", lalu login ke Tokopedia Seller di jendela yang terbuka.`,
    });
  }

  try {
    const result = await scrapeOrder(input, account);
    res.json(result);
  } catch (e) {
    const msg = e.message === 'NO_HTTP_TAB'
      ? 'Tidak ada tab Tokopedia/web yang terbuka di Vivaldi debug. Buka dulu satu tab https (mis. dashboard Tokopedia Seller), lalu coba lagi.'
      : (e.message || String(e));
    res.status(500).json({ ok: false, error: e.message, message: msg });
  }
});

// Endpoint: batalkan job aktif — hapus file scraped job ini + bulk-job.json
app.post('/api/cancel-job', (req, res) => {
  const job = activeBulkJob || loadBulkJobFile();
  if (!job) return res.json({ ok: true, message: 'Tidak ada job aktif.' });
  if (job.running) {
    job.running = false;
    job.sseClients.forEach((c) => { try { c.end(); } catch (_) {} });
    job.sseClients = [];
  }
  // Hapus semua file scraping milik job ini
  const jobSet = new Set(job.orders);
  let deleted = 0;
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (!f.startsWith('shopee-order-')) continue;
      const m = f.match(/^shopee-order-([A-Za-z0-9]+)-/);
      if (m && jobSet.has(m[1])) { fs.unlinkSync(path.join(DATA_DIR, f)); deleted++; }
    }
  } catch (_) {}
  // Hapus bulk-job.json
  try { fs.unlinkSync(BULK_JOB_FILE); } catch (_) {}
  activeBulkJob = null;
  console.log(`[bulk] Job dibatalkan — ${deleted} file dihapus`);
  res.json({ ok: true, deleted });
});

// Endpoint: status job bulk + daftar pending (progress dilacak per-job via job.done).
app.get('/api/bulk-status', (req, res) => {
  // Reload dari file jika tidak sedang running (agar perubahan file langsung terdeteksi)
  if (!activeBulkJob || !activeBulkJob.running) {
    const f = loadBulkJobFile();
    if (f) activeBulkJob = f;
  }
  if (!activeBulkJob) return res.json({ hasJob: false });
  const j = activeBulkJob;
  if (!Array.isArray(j.done)) j.done = [];
  const pending = j.orders.filter((o) => !j.done.includes(o));
  res.json({
    hasJob: true,
    running: j.running || false,
    finished: j.done.length >= j.orders.length,
    total: j.orders.length,
    doneCount: j.done.length,
    pending,
    account: j.account,
    startedAt: j.startedAt,
  });
});

// Endpoint: cek order_sn mana yang sudah ada file-nya (untuk check-scraped manual).
app.get('/api/check-scraped', (req, res) => {
  const raw = (req.query.orders || '').trim();
  const orders = raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  const scraped = loadScrapedSet();
  res.json({
    scraped: orders.filter((o) => scraped.has(o)),
    pending: orders.filter((o) => !scraped.has(o)),
    total: orders.length,
  });
});

// Helper: jalankan loop scraping (dipakai oleh scrape-bulk dan bulk-continue).
// Progress dilacak PER-JOB lewat job.done[] (order yang berhasil), supaya resume
// akurat & tidak terkontaminasi file dari sesi lain.
async function runBulkLoop(job, toProcess, res) {
  if (!Array.isArray(job.done)) job.done = [];
  job.stopRequested = false;
  const idxMap = new Map(job.orders.map((o, i) => [o, i]));

  const sendAll = (evt, data) => {
    const line = `event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`;
    job.sseClients = job.sseClients.filter((c) => {
      try { c.write(line); return true; } catch (_) { return false; }
    });
  };

  // Alasan berhenti: stop manual atau semua klien SSE terputus (refresh/tutup browser).
  const shouldStop = () => job.stopRequested || job.sseClients.length === 0;

  sendAll('start', { total: job.orders.length, doneOffset: job.done.length });

  for (let i = 0; i < toProcess.length; i++) {
    if (shouldStop()) {
      job.running = false;
      saveBulkJobFile(job);
      console.log(`[bulk] dihentikan — ${job.done.length}/${job.orders.length} selesai`);
      return;
    }

    const input = toProcess[i];
    const globalIdx = idxMap.has(input) ? idxMap.get(input) : i;
    sendAll('progress', { index: globalIdx, total: job.orders.length, order: input, status: 'scraping' });
    try {
      const result = await scrapeOrder(input, job.account);
      if (!job.done.includes(input)) job.done.push(input);
      saveBulkJobFile(job);
      sendAll('progress', { index: globalIdx, total: job.orders.length, order: input, status: 'done', result, doneCount: job.done.length });
    } catch (e) {
      // Gagal → TIDAK masuk done, akan diulang saat resume.
      const msg = e.message === 'NO_HTTP_TAB' ? 'Tidak ada tab web terbuka di Vivaldi.' : (e.message || String(e));
      console.error(`[bulk] order ${input} GAGAL:`, msg);
      sendAll('progress', { index: globalIdx, total: job.orders.length, order: input, status: 'error', message: msg, doneCount: job.done.length });
    }
    if (i < toProcess.length - 1) {
      const delay = calcDelay(i + 1, toProcess.length);
      sendAll('delay', { index: globalIdx + 1, total: job.orders.length, ms: delay, reason: delay > 8000 ? 'istirahat panjang' : delay > 4000 ? 'jeda pendek' : 'normal' });
      // Delay dibagi jadi interval kecil agar bisa berhenti cepat saat stop/disconnect.
      const until = Date.now() + delay;
      while (Date.now() < until) {
        if (shouldStop()) {
          job.running = false;
          saveBulkJobFile(job);
          console.log(`[bulk] dihentikan saat delay — ${job.done.length}/${job.orders.length}`);
          return;
        }
        await new Promise((r) => setTimeout(r, Math.min(500, until - Date.now())));
      }
    }
  }

  job.running = false;
  saveBulkJobFile(job);
  const pending = job.orders.filter((o) => !job.done.includes(o));
  sendAll('done', { total: job.orders.length, doneCount: job.done.length, pending });
  job.sseClients.forEach((c) => { try { c.end(); } catch (_) {} });
  job.sseClients = [];
}

// Endpoint bulk: scrape SEMUA order yang dikirim (lama maupun baru).
// Tidak meng-skip yang sudah pernah tersimpan, tidak memblokir karena "job aktif".
app.get('/api/scrape-bulk', async (req, res) => {
  const raw = (req.query.orders || '').trim();
  const account = req.query.account || null;
  if (!raw) return res.status(400).json({ ok: false, error: 'Parameter orders wajib diisi.' });

  const orders = raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  if (!orders.length) return res.status(400).json({ ok: false, error: 'Tidak ada nomor order.' });

  let cdpUrl;
  try { cdpUrl = resolveAccount(account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL', message: 'Akun tidak dikenal di accounts.json.' }); }

  const cdp = await checkCdp(cdpUrl);
  if (!cdp.ok) {
    return res.status(503).json({ ok: false, error: 'CDP_UNREACHABLE',
      message: `Vivaldi debug belum terhubung (port ${portOf(cdpUrl)}${account ? ', akun "' + account + '"' : ''}). Jalankan start-vivaldi-debug.bat terlebih dahulu.` });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Job baru: done[] kosong, lacak progress per-job untuk resume bila terinterupsi.
  const job = { orders, account, startedAt: new Date().toISOString(), running: true, stopRequested: false, done: [], sseClients: [res] };
  activeBulkJob = job;
  saveBulkJobFile(job);
  req.on('close', () => { job.sseClients = job.sseClients.filter((c) => c !== res); });

  // Scrape SEMUA order yang dikirim — termasuk yang sudah pernah di-scrape sebelumnya.
  await runBulkLoop(job, orders, res);
});

// Endpoint lanjutkan job terakhir (tanpa paste ulang).
app.get('/api/bulk-continue', async (req, res) => {
  if (!activeBulkJob) activeBulkJob = loadBulkJobFile();
  if (!activeBulkJob) return res.status(404).json({ ok: false, error: 'Tidak ada job tersimpan.' });
  const job = activeBulkJob;
  if (!Array.isArray(job.done)) job.done = [];

  let cdpUrl;
  try { cdpUrl = resolveAccount(job.account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL' }); }

  const cdp = await checkCdp(cdpUrl);
  if (!cdp.ok) {
    return res.status(503).json({ ok: false, error: 'CDP_UNREACHABLE',
      message: `Vivaldi debug belum terhubung. Jalankan start-vivaldi-debug.bat terlebih dahulu.` });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  job.running = true;
  job.stopRequested = false;
  job.sseClients = [res];
  req.on('close', () => { job.sseClients = job.sseClients.filter((c) => c !== res); });

  // Resume: proses order yang BELUM berhasil (tidak ada di job.done) — gagal pun diulang.
  const pending = job.orders.filter((o) => !job.done.includes(o));
  if (!pending.length) {
    res.write(`event: done\ndata: ${JSON.stringify({ total: job.orders.length, doneCount: job.done.length, pending: [] })}\n\n`);
    job.running = false;
    saveBulkJobFile(job);
    res.end();
    return;
  }
  await runBulkLoop(job, pending, res);
});

// Endpoint: hentikan job yang sedang berjalan (tombol Stop). Progress (job.done) tersimpan.
app.post('/api/stop-bulk', (req, res) => {
  const job = activeBulkJob;
  if (!job || !job.running) return res.json({ ok: true, running: false, message: 'Tidak ada job berjalan.' });
  job.stopRequested = true;
  job.running = false;
  saveBulkJobFile(job);
  const done = Array.isArray(job.done) ? job.done.length : 0;
  console.log(`[bulk] Stop diminta — ${done}/${job.orders.length} selesai`);
  res.json({ ok: true, running: false, doneCount: done, total: job.orders.length });
});

// Endpoint reconnect SSE ke job bulk yang masih aktif di memory.
app.get('/api/scrape-bulk-reconnect', (req, res) => {
  if (!activeBulkJob || !activeBulkJob.running) {
    return res.status(404).json({ ok: false, error: 'Tidak ada job aktif.' });
  }
  const job = activeBulkJob;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  const scraped = loadScrapedSet();
  const doneCount = job.orders.filter((o) => scraped.has(o)).length;
  res.write(`event: reconnect\ndata: ${JSON.stringify({ total: job.orders.length, doneCount })}\n\n`);
  job.sseClients.push(res);
});

// Hitung jeda antar order: acak + sesekali istirahat panjang
function calcDelay(idx, total) {
  // Base acak 0.5–1.5 detik (dikurangi dari 1.5–4)
  let ms = 500 + Math.random() * 1000;
  // Setiap ~15 order (acak 12–18): jeda pendek extra 1.5–3 detik
  const shortBreakEvery = 12 + Math.floor(Math.random() * 6);
  if (idx % shortBreakEvery === 0) ms += 1500 + Math.random() * 1500;
  // Setiap ~50 order (acak 45–55): istirahat panjang 8–15 detik
  const longBreakEvery = 45 + Math.floor(Math.random() * 10);
  if (idx % longBreakEvery === 0) ms += 8000 + Math.random() * 7000;
  return Math.round(ms);
}

// ════════════════════════════════════════════════════════════════════════════
// Jakarta Notebook — scrape produk berdasarkan SKU, ekspor ke format Master.
// ════════════════════════════════════════════════════════════════════════════
const { scrapeJaknotSku } = require('./jaknot');
const XLSX = require('xlsx');
const JAKNOT_JOB_FILE = path.join(DATA_DIR, 'jaknot-job.json');

// Header persis sesuai Master Product (urutan kolom dipertahankan).
const MASTER_HEADERS = [
  'Nama Produk', 'Link', 'Nama Varian 1', 'Nilai Varian 1', 'Nama Varian 2', 'Nilai Varian 2',
  'Kode SKU', 'Pick N Go', 'Harga', 'Berat (gr)', 'Volume Kemasan (cm)', 'Terjual', 'Status',
  'Perubahan Terakhir', '[Shopee] Markaz Mall', 'Product ID Markaz Mall',
  '[Tokopedia Tiktok Seller Center] MarkazMall', 'Product ID MarkazMall',
  '[Shopee] KlikStore SBY', 'Product ID KlikStore SBY', '[Shopee] StoreMall', 'Product ID StoreMall',
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())} ${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function rowToMasterArray(r) {
  return [
    r.nama || '', r.link || '', r.varian1Name || '', r.varian1Val || '', r.varian2Name || '', r.varian2Val || '',
    r.sku || '', '', r.harga != null ? r.harga : '', r.berat_gr != null ? r.berat_gr : '', r.volume_cm || '', '',
    r.status || '', stampNow(), '', '', '', '', '', '', '', '',
  ];
}

let jaknotJob = loadJaknotFile();
function loadJaknotFile() {
  try {
    const j = JSON.parse(fs.readFileSync(JAKNOT_JOB_FILE, 'utf8'));
    if (!j || !Array.isArray(j.skus)) return null;
    j.sseClients = []; j.running = false;
    if (!Array.isArray(j.done)) j.done = [];
    if (!j.rows || typeof j.rows !== 'object') j.rows = {};
    return j;
  } catch (_) { return null; }
}
function saveJaknotFile(job) {
  try { const { sseClients, ...d } = job; fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(JAKNOT_JOB_FILE, JSON.stringify(d, null, 2), 'utf8'); } catch (_) {}
}

async function runJaknotLoop(job, toProcess) {
  if (!Array.isArray(job.done)) job.done = [];
  if (!job.rows) job.rows = {};
  job.stopRequested = false;
  const idxMap = new Map(job.skus.map((s, i) => [s, i]));
  const sendAll = (evt, data) => {
    const line = `event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`;
    job.sseClients = job.sseClients.filter((c) => { try { c.write(line); return true; } catch (_) { return false; } });
  };
  const shouldStop = () => job.stopRequested || job.sseClients.length === 0;

  sendAll('start', { total: job.skus.length, doneOffset: job.done.length });
  for (let i = 0; i < toProcess.length; i++) {
    if (shouldStop()) { job.running = false; saveJaknotFile(job); console.log(`[jaknot] dihentikan — ${job.done.length}/${job.skus.length}`); return; }
    const sku = toProcess[i];
    const gi = idxMap.has(sku) ? idxMap.get(sku) : i;
    sendAll('progress', { index: gi, total: job.skus.length, sku, status: 'scraping' });
    try {
      const row = await scrapeJaknotSku(sku);
      job.rows[sku] = row;
      if (!job.done.includes(sku)) job.done.push(sku);
      saveJaknotFile(job);
      sendAll('progress', { index: gi, total: job.skus.length, sku, status: 'done', row, doneCount: job.done.length });
    } catch (e) {
      const row = { sku, ok: false, error: e.message || String(e) };
      job.rows[sku] = row;
      if (!job.done.includes(sku)) job.done.push(sku); // tetap tandai diproses (gagal tercatat, tidak diulang)
      saveJaknotFile(job);
      sendAll('progress', { index: gi, total: job.skus.length, sku, status: 'error', message: row.error, doneCount: job.done.length });
    }
    if (i < toProcess.length - 1) {
      const delay = 700 + Math.floor(Math.random() * 700); // jeda sopan 0.7–1.4 dtk
      const until = Date.now() + delay;
      while (Date.now() < until) {
        if (shouldStop()) { job.running = false; saveJaknotFile(job); return; }
        await new Promise((r) => setTimeout(r, Math.min(300, until - Date.now())));
      }
    }
  }
  job.running = false; saveJaknotFile(job);
  const pending = job.skus.filter((s) => !job.done.includes(s));
  const okCount = Object.values(job.rows).filter((r) => r && r.ok).length;
  sendAll('done', { total: job.skus.length, doneCount: job.done.length, okCount, pending });
  job.sseClients.forEach((c) => { try { c.end(); } catch (_) {} });
  job.sseClients = [];
}

function jaknotSseHeaders(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
}

// Mulai scrape SKU baru (selalu fresh — scrape semua yang dikirim).
app.get('/api/jaknot-scrape', async (req, res) => {
  const raw = (req.query.skus || '').trim();
  if (!raw) return res.status(400).json({ ok: false, error: 'Parameter skus wajib diisi.' });
  const skus = [...new Set(raw.split(/[\n,;\s]+/).map((s) => s.trim()).filter(Boolean))];
  if (!skus.length) return res.status(400).json({ ok: false, error: 'Tidak ada SKU.' });

  jaknotSseHeaders(res);
  const job = { skus, startedAt: new Date().toISOString(), running: true, stopRequested: false, done: [], rows: {}, sseClients: [res] };
  jaknotJob = job;
  saveJaknotFile(job);
  req.on('close', () => { job.sseClients = job.sseClients.filter((c) => c !== res); });
  await runJaknotLoop(job, skus);
});

// Lanjutkan job SKU yang terhenti (proses yang belum diproses).
app.get('/api/jaknot-continue', async (req, res) => {
  if (!jaknotJob) jaknotJob = loadJaknotFile();
  if (!jaknotJob) return res.status(404).json({ ok: false, error: 'Tidak ada job SKU tersimpan.' });
  const job = jaknotJob;
  if (!Array.isArray(job.done)) job.done = [];
  jaknotSseHeaders(res);
  job.running = true; job.stopRequested = false; job.sseClients = [res];
  req.on('close', () => { job.sseClients = job.sseClients.filter((c) => c !== res); });
  const pending = job.skus.filter((s) => !job.done.includes(s));
  if (!pending.length) {
    res.write(`event: done\ndata: ${JSON.stringify({ total: job.skus.length, doneCount: job.done.length, okCount: Object.values(job.rows).filter((r) => r && r.ok).length, pending: [] })}\n\n`);
    job.running = false; saveJaknotFile(job); res.end(); return;
  }
  await runJaknotLoop(job, pending);
});

app.post('/api/jaknot-stop', (req, res) => {
  if (!jaknotJob || !jaknotJob.running) return res.json({ ok: true, running: false });
  jaknotJob.stopRequested = true; jaknotJob.running = false; saveJaknotFile(jaknotJob);
  console.log(`[jaknot] Stop diminta — ${jaknotJob.done.length}/${jaknotJob.skus.length}`);
  res.json({ ok: true, running: false, doneCount: jaknotJob.done.length, total: jaknotJob.skus.length });
});

app.get('/api/jaknot-status', (req, res) => {
  if (!jaknotJob || !jaknotJob.running) { const f = loadJaknotFile(); if (f) jaknotJob = f; }
  if (!jaknotJob) return res.json({ hasJob: false });
  const j = jaknotJob;
  if (!Array.isArray(j.done)) j.done = [];
  const pending = j.skus.filter((s) => !j.done.includes(s));
  const okCount = Object.values(j.rows || {}).filter((r) => r && r.ok).length;
  const failCount = j.done.length - okCount;
  res.json({
    hasJob: true, running: j.running || false, finished: j.done.length >= j.skus.length,
    total: j.skus.length, doneCount: j.done.length, okCount, failCount, pending,
    rows: Object.values(j.rows || {}), startedAt: j.startedAt,
  });
});

app.post('/api/jaknot-cancel', (req, res) => {
  if (jaknotJob && jaknotJob.running) { jaknotJob.sseClients.forEach((c) => { try { c.end(); } catch (_) {} }); }
  jaknotJob = null;
  try { fs.unlinkSync(JAKNOT_JOB_FILE); } catch (_) {}
  console.log('[jaknot] Job dibatalkan');
  res.json({ ok: true });
});

// Ekspor hasil scrape ke file .xlsx berformat Master Product.
app.get('/api/jaknot-export', (req, res) => {
  if (!jaknotJob) jaknotJob = loadJaknotFile();
  if (!jaknotJob || !jaknotJob.rows) return res.status(404).json({ ok: false, error: 'Tidak ada data untuk diekspor.' });
  // Hanya baris berhasil, urut sesuai input.
  const rows = jaknotJob.skus.map((s) => jaknotJob.rows[s]).filter((r) => r && r.ok);
  if (!rows.length) return res.status(400).json({ ok: false, error: 'Belum ada produk berhasil di-scrape.' });
  const aoa = [MASTER_HEADERS, ...rows.map(rowToMasterArray)];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'MasterProduct');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const fn = `JakNot_MasterProduct_${new Date().toISOString().slice(0, 10)}.xlsx`;
  res.setHeader('Content-Disposition', `attachment; filename="${fn}"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ════════════════════════════════════════════════════════════════════════════
// Jakmall — scrape pesanan mitra by nomor pesanan/invoice, ekspor format Laporan.
// ════════════════════════════════════════════════════════════════════════════
const JM = require('./jakmall');
const JAKMALL_JOB_FILE = path.join(DATA_DIR, 'jakmall-job.json');
const LAPORAN_HEADERS = [
  'Tanggal Pesanan Terbuat', 'Tanggal Pesanan Selesai', 'Kode Pesanan', 'Nama Toko', 'Jenis Channel',
  'Kode Invoice Channel', 'Status Pesanan', 'Jumlah Produk', 'Total Harga Produk', 'Biaya Tambahan',
  'Biaya Mitra Jakmall', 'Total Transaksi', 'Jenis Ekspedisi', 'Cashless',
];
function laporanRowArray(r) {
  return [
    r.tglTerbuat || '', r.tglSelesai || '', r.kodePesanan || '', r.namaToko || '', r.jenisChannel || '',
    r.kodeInvoice || '', r.status || '', r.jumlahProduk === '' ? '' : r.jumlahProduk,
    r.totalHargaProduk != null ? r.totalHargaProduk : '', r.biayaTambahan != null ? r.biayaTambahan : '',
    r.biayaMitra != null ? r.biayaMitra : '', r.totalTransaksi != null ? r.totalTransaksi : '',
    r.jenisEkspedisi || '', r.cashless || '',
  ];
}

let jakmallJob = loadJakmallFile();
function loadJakmallFile() {
  try {
    const j = JSON.parse(fs.readFileSync(JAKMALL_JOB_FILE, 'utf8'));
    if (!j || !Array.isArray(j.orders)) return null;
    j.sseClients = []; j.running = false;
    if (!Array.isArray(j.done)) j.done = [];
    if (!j.rows || typeof j.rows !== 'object') j.rows = {};
    return j;
  } catch (_) { return null; }
}
function saveJakmallFile(job) {
  try { const { sseClients, _page1, ...d } = job; fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(JAKMALL_JOB_FILE, JSON.stringify(d, null, 2), 'utf8'); } catch (_) {}
}

async function runJakmallLoop(job, toProcess) {
  if (!Array.isArray(job.done)) job.done = [];
  if (!job.rows) job.rows = {};
  job.stopRequested = false;
  const sendAll = (evt, data) => {
    const line = `event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`;
    job.sseClients = job.sseClients.filter((c) => { try { c.write(line); return true; } catch (_) { return false; } });
  };
  const shouldStop = () => job.stopRequested || job.sseClients.length === 0;
  const idxMap = new Map(job.orders.map((s, i) => [s, i]));

  sendAll('start', { total: job.orders.length, doneOffset: job.done.length });

  // Pakai instance Vivaldi milik AKUN jakmall terpilih (port khusus, terpisah dari browser kerja).
  const cdpUrl = job.cdpUrl;
  const portNum = portOf(cdpUrl);
  const fatal = (message) => {
    sendAll('fatal', { message });
    job.running = false; saveJakmallFile(job);
    job.sseClients.forEach((c) => { try { c.end(); } catch (_) {} }); job.sseClients = [];
  };
  if (!cdpUrl) { fatal('Akun jakmall tidak punya cdpUrl. Periksa accounts.json.'); return; }
  const cdp = await checkCdp(cdpUrl);
  if (!cdp.ok) {
    fatal(`Browser akun jakmall (port ${portNum}) belum berjalan. Klik "Buka Browser Akun" di tab ini, login Jakmall, lalu coba lagi.`);
    return;
  }
  // Pastikan instance ini benar-benar punya tab jakmall yang login.
  try {
    const probe = await JM.fetchListPage(cdpUrl, job.startDate, job.endDate, 1);
    if (!Array.isArray(probe)) throw new Error('respons tak terduga');
    // simpan halaman 1 agar tidak fetch ulang
    job._page1 = probe;
  } catch (e) {
    fatal(`Tidak bisa baca daftar pesanan di browser akun jakmall (port ${portNum}): ${e.message}. Pastikan tab jakmall.com/mitra terbuka & sudah login.`);
    return;
  }

  // ── Fase 1: muat daftar pesanan (paginasi) sampai semua order ketemu / habis ──
  const pendingSet = new Set(toProcess);
  const index = job._index || {}; // key -> listItem.attributes.id
  const stillNeed = () => toProcess.some((o) => pendingSet.has(o) && !index[o]);
  let page = 1; const MAX_PAGES = 60;
  while (stillNeed() && page <= MAX_PAGES) {
    if (shouldStop()) { job.running = false; saveJakmallFile(job); return; }
    let data;
    try {
      // Halaman 1 sudah diambil saat probe — pakai ulang agar tidak fetch ganda.
      data = (page === 1 && job._page1) ? job._page1 : await JM.fetchListPage(cdpUrl, job.startDate, job.endDate, page);
      if (page === 1) job._page1 = null;
    }
    catch (e) { sendAll('listing', { page, error: e.message }); break; }
    for (const it of data) {
      const id = it.attributes && it.attributes.id;
      for (const k of JM.orderKeys(it)) { if (!index[k]) index[k] = id; }
    }
    const foundNow = toProcess.filter((o) => index[o]).length;
    sendAll('listing', { page, scanned: data.length, found: foundNow, total: toProcess.length });
    if (data.length < 25) break; // halaman terakhir
    page++;
  }
  job._index = index;

  // ── Fase 2: ambil detail tiap order, petakan ke baris Laporan ──
  for (let i = 0; i < toProcess.length; i++) {
    if (shouldStop()) { job.running = false; saveJakmallFile(job); return; }
    const ord = toProcess[i];
    const gi = idxMap.has(ord) ? idxMap.get(ord) : i;
    sendAll('progress', { index: gi, total: job.orders.length, order: ord, status: 'scraping' });
    try {
      const id = index[ord];
      if (!id) throw new Error('Order tidak ditemukan dalam rentang tanggal');
      const detail = await JM.fetchDetail(cdpUrl, id);
      if (!detail) throw new Error('Gagal memuat detail order');
      const mapped = JM.mapRow(detail);
      job.rows[ord] = { ok: true, order: ord, ...mapped.row };
      if (!job.done.includes(ord)) job.done.push(ord);
      saveJakmallFile(job);
      sendAll('progress', { index: gi, total: job.orders.length, order: ord, status: 'done', row: job.rows[ord], doneCount: job.done.length });
    } catch (e) {
      job.rows[ord] = { ok: false, order: ord, error: e.message || String(e) };
      if (!job.done.includes(ord)) job.done.push(ord);
      saveJakmallFile(job);
      sendAll('progress', { index: gi, total: job.orders.length, order: ord, status: 'error', message: job.rows[ord].error, doneCount: job.done.length });
    }
    if (i < toProcess.length - 1) {
      const until = Date.now() + 500 + Math.floor(Math.random() * 400);
      while (Date.now() < until) { if (shouldStop()) { job.running = false; saveJakmallFile(job); return; } await new Promise((r) => setTimeout(r, Math.min(250, until - Date.now()))); }
    }
  }
  job.running = false; saveJakmallFile(job);
  const pending = job.orders.filter((o) => !job.done.includes(o));
  const okCount = Object.values(job.rows).filter((r) => r && r.ok).length;
  sendAll('done', { total: job.orders.length, doneCount: job.done.length, okCount, pending });
  job.sseClients.forEach((c) => { try { c.end(); } catch (_) {} }); job.sseClients = [];
}

function jmSse(res) { res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Connection', 'keep-alive'); res.flushHeaders(); }

app.get('/api/jakmall-scrape', async (req, res) => {
  const raw = (req.query.orders || '').trim();
  if (!raw) return res.status(400).json({ ok: false, error: 'Parameter orders wajib diisi.' });
  const orders = [...new Set(raw.split(/[\n,;\s]+/).map((s) => s.trim()).filter(Boolean))];
  if (!orders.length) return res.status(400).json({ ok: false, error: 'Tidak ada nomor pesanan.' });
  const def = JM.defaultDateRange();
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.start || '') ? req.query.start : def.startDate;
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.end || '') ? req.query.end : def.endDate;

  // Akun jakmall terpilih → cdpUrl instance khusus (terpisah dari browser kerja).
  const account = req.query.account || null;
  let cdpUrl;
  try { cdpUrl = resolveAccount(account).cdpUrl; }
  catch (e) { return res.status(400).json({ ok: false, error: 'AKUN_TIDAK_DIKENAL', message: 'Akun jakmall tidak dikenal di accounts.json.' }); }

  jmSse(res);
  const job = { orders, account, cdpUrl, startDate, endDate, startedAt: new Date().toISOString(), running: true, stopRequested: false, done: [], rows: {}, _index: {}, sseClients: [res] };
  jakmallJob = job;
  saveJakmallFile(job);
  req.on('close', () => { job.sseClients = job.sseClients.filter((c) => c !== res); });
  await runJakmallLoop(job, orders);
});

app.get('/api/jakmall-continue', async (req, res) => {
  if (!jakmallJob) jakmallJob = loadJakmallFile();
  if (!jakmallJob) return res.status(404).json({ ok: false, error: 'Tidak ada job tersimpan.' });
  const job = jakmallJob;
  if (!Array.isArray(job.done)) job.done = [];
  // Resolusi ulang cdpUrl dari akun (jaga-jaga port berubah / job dari file lama).
  try { job.cdpUrl = resolveAccount(job.account || null).cdpUrl; } catch (_) {}
  jmSse(res);
  job.running = true; job.stopRequested = false; job.sseClients = [res];
  req.on('close', () => { job.sseClients = job.sseClients.filter((c) => c !== res); });
  const pending = job.orders.filter((o) => !job.done.includes(o));
  if (!pending.length) {
    res.write(`event: done\ndata: ${JSON.stringify({ total: job.orders.length, doneCount: job.done.length, okCount: Object.values(job.rows).filter((r) => r && r.ok).length, pending: [] })}\n\n`);
    job.running = false; saveJakmallFile(job); res.end(); return;
  }
  await runJakmallLoop(job, pending);
});

app.post('/api/jakmall-stop', (req, res) => {
  if (!jakmallJob || !jakmallJob.running) return res.json({ ok: true, running: false });
  jakmallJob.stopRequested = true; jakmallJob.running = false; saveJakmallFile(jakmallJob);
  console.log(`[jakmall] Stop diminta — ${jakmallJob.done.length}/${jakmallJob.orders.length}`);
  res.json({ ok: true, running: false, doneCount: jakmallJob.done.length, total: jakmallJob.orders.length });
});

app.get('/api/jakmall-status', (req, res) => {
  if (!jakmallJob || !jakmallJob.running) { const f = loadJakmallFile(); if (f) jakmallJob = f; }
  if (!jakmallJob) return res.json({ hasJob: false });
  const j = jakmallJob;
  if (!Array.isArray(j.done)) j.done = [];
  const pending = j.orders.filter((o) => !j.done.includes(o));
  const okCount = Object.values(j.rows || {}).filter((r) => r && r.ok).length;
  res.json({
    hasJob: true, running: j.running || false, finished: j.done.length >= j.orders.length,
    total: j.orders.length, doneCount: j.done.length, okCount, failCount: j.done.length - okCount,
    pending, rows: Object.values(j.rows || {}), startDate: j.startDate, endDate: j.endDate, startedAt: j.startedAt,
  });
});

app.post('/api/jakmall-cancel', (req, res) => {
  if (jakmallJob && jakmallJob.running) { jakmallJob.sseClients.forEach((c) => { try { c.end(); } catch (_) {} }); }
  jakmallJob = null;
  try { fs.unlinkSync(JAKMALL_JOB_FILE); } catch (_) {}
  console.log('[jakmall] Job dibatalkan');
  res.json({ ok: true });
});

app.get('/api/jakmall-export', (req, res) => {
  if (!jakmallJob) jakmallJob = loadJakmallFile();
  if (!jakmallJob || !jakmallJob.rows) return res.status(404).json({ ok: false, error: 'Tidak ada data untuk diekspor.' });
  const rows = jakmallJob.orders.map((o) => jakmallJob.rows[o]).filter((r) => r && r.ok);
  if (!rows.length) return res.status(400).json({ ok: false, error: 'Belum ada pesanan berhasil di-scrape.' });
  const aoa = [LAPORAN_HEADERS, ...rows.map(laporanRowArray)];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'LaporanPesanan');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename="Jakmall_LaporanPesanan_${new Date().toISOString().slice(0, 10)}.xlsx"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('==================================================');
  console.log('  ScrapWeb berjalan di:  http://localhost:' + PORT);
  console.log('  Pastikan Vivaldi debug aktif (jalankan .bat).');
  console.log('==================================================');
});
