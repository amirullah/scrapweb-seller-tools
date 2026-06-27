'use strict';

// Scraper pesanan Jakmall (area mitra/affiliate). Halaman butuh login, jadi
// dipanggil lewat sesi browser Vivaldi (CDP) yang sudah login jakmall —
// fetch() dijalankan DI DALAM tab jakmall (credentials:'include').
//
// Alur: muat daftar pesanan (/_api/affiliate/purchase-history/list, paginasi
// dalam rentang tanggal) → cocokkan input (Kode Invoice / Kode Pesanan /
// Transaksi) → ambil /detail/<id> untuk jumlah produk → petakan ke 14 kolom
// format Laporan Pesanan.

const WebSocket = require('ws');

const PORTS = [9226, 9222, 9223, 9224, 9225];
const API = 'https://www.jakmall.com/_api/affiliate/purchase-history';

// ── CDP: cari instance Vivaldi yang punya tab jakmall (sudah login) ───────────
async function findJakmallCdp() {
  for (const port of PORTS) {
    const url = `http://127.0.0.1:${port}`;
    try {
      const list = await (await fetch(`${url}/json/list`)).json();
      if (Array.isArray(list) && list.some((t) => t.type === 'page' && /jakmall\.com/i.test(t.url || ''))) {
        return url;
      }
    } catch (_) { /* port mati, lanjut */ }
  }
  return null;
}

// Jalankan fetch() di dalam tab jakmall (pakai cookie login). Kembalikan JSON/teks.
// TIDAK meng-activate tab (tidak mengganggu tab lain) — Runtime.evaluate jalan
// walau tab di latar belakang.
async function fetchInJakmall(cdpUrl, targetUrl) {
  const list = await (await fetch(`${cdpUrl}/json/list`)).json();
  const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && /^https?:/.test(t.url));
  const target = pages.find((t) => /jakmall\.com/i.test(t.url));
  if (!target) throw new Error('Tab jakmall tidak ditemukan di instance ini (buka & login jakmall.com/mitra dulu).');

  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  let nextId = 1; const pending = new Map();
  ws.on('message', (d) => {
    let m; try { m = JSON.parse(d.toString()); } catch (_) { return; }
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
  });
  const send = (method, params = {}, to = 25000) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, to);
    pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
    try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(t); rej(e); }
  });
  try {
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('ws open timeout')), 10000); ws.on('open', () => { clearTimeout(t); res(); }); ws.on('error', (e) => { clearTimeout(t); rej(e); }); });
    const expr = `(async()=>{const r=await fetch(${JSON.stringify(targetUrl)},{credentials:'include',headers:{'Accept':'application/json','X-Requested-With':'XMLHttpRequest'}});return JSON.stringify({status:r.status,text:await r.text()});})()`;
    const ev = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const raw = ev && ev.result && ev.result.value;
    if (!raw) throw new Error('Respons kosong dari jakmall');
    const { status, text } = JSON.parse(raw);
    let json = null; try { json = JSON.parse(text); } catch (_) {}
    return { status, json, text };
  } finally { try { ws.close(); } catch (_) {} }
}

// ── Util ──────────────────────────────────────────────────────────────────
function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}
function ymd(d) { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }

// Rentang tanggal default: ~6 bulan ke belakang s/d hari ini (batas API jakmall).
function defaultDateRange() {
  const end = new Date();
  const start = new Date(); start.setMonth(start.getMonth() - 6); start.setDate(start.getDate() + 2);
  return { startDate: ymd(start), endDate: ymd(end) };
}

// Identitas yang bisa dipakai mencocokkan input user ke sebuah order.
function orderKeys(item) {
  const a = item.attributes || {};
  const inv = a && item.relations && item.relations.channel && item.relations.channel.data
    && item.relations.channel.data.attributes && item.relations.channel.data.attributes.invoice;
  return [a.id, a.transaction_id, a.billing_id, inv].filter(Boolean).map(String);
}

// Petakan data order (dari /detail, yang memuat items) ke baris 14 kolom Laporan.
function mapRow(data) {
  const A = data.attributes || {};
  const R = data.relations || {};
  const ch = (R.channel && R.channel.data && R.channel.data.attributes) || {};
  const ship = (R.shipping_information && R.shipping_information.data && R.shipping_information.data.attributes) || {};
  const statusTitle = (R.order_status && R.order_status.data && R.order_status.data.attributes && R.order_status.data.attributes.title) || '';

  // Jumlah produk = total qty semua item di semua sub-order (details[].items[]).
  let qty = 0; let hasItems = false;
  const dets = R.details && R.details.data ? (Array.isArray(R.details.data) ? R.details.data : [R.details.data]) : [];
  for (const s of dets) {
    const items = s.relations && s.relations.items && s.relations.items.data;
    if (Array.isArray(items)) { hasItems = true; for (const it of items) qty += (it.attributes && it.attributes.quantity) || 0; }
  }

  const itemPrice = A.item_price_total || 0;
  const fee = A.affiliate_fee || 0;
  const total = A.order_total != null ? A.order_total : (A.payment_total || 0);

  return {
    id: A.id,
    invoice: ch.invoice || '',
    ok: true,
    row: {
      tglTerbuat: fmtDate(A.created_at),
      tglSelesai: fmtDate(A.finished_at),
      kodePesanan: A.id || '',
      namaToko: ch.name || '',
      jenisChannel: ch.marketplace_source || '',
      kodeInvoice: ch.invoice || '',
      status: statusTitle,
      jumlahProduk: hasItems ? qty : '',
      totalHargaProduk: itemPrice,
      biayaTambahan: Math.max(0, total - itemPrice - fee),
      biayaMitra: fee,
      totalTransaksi: total,
      jenisEkspedisi: ship.service || ship.displayed_name || '',
      cashless: A.is_cashless ? 'Ya' : 'Tidak',
    },
  };
}

// Ambil satu halaman daftar pesanan.
async function fetchListPage(cdpUrl, startDate, endDate, page) {
  const u = `${API}/list?tab=all_status&start_date=${startDate}&end_date=${endDate}&page=${page}`;
  const r = await fetchInJakmall(cdpUrl, u);
  if (r.status !== 200 || !r.json) throw new Error(`Gagal memuat daftar (HTTP ${r.status})`);
  const data = Array.isArray(r.json.data) ? r.json.data : [];
  return data;
}

// Ambil detail satu order by id jakmall.
async function fetchDetail(cdpUrl, id) {
  const r = await fetchInJakmall(cdpUrl, `${API}/detail/${encodeURIComponent(id)}`);
  if (r.status !== 200 || !r.json || !r.json.data) return null;
  return r.json.data;
}

module.exports = { findJakmallCdp, fetchInJakmall, fetchListPage, fetchDetail, mapRow, orderKeys, defaultDateRange, fmtDate };
