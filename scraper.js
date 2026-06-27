'use strict';

// Mesin scraping: CDP mentah via WebSocket (kebal kuirk Vivaldi).
// Membuka tab khusus, mengarahkan ke URL order, menangkap respons API,
// lalu memparse data order Tokopedia/TikTok Shop menjadi ringkasan rapi.

const WebSocket = require('ws');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// CDP_URL_DEFAULT = endpoint default (akun tunggal / backward-compatible).
// Untuk multi-akun, tiap akun punya cdpUrl (port) sendiri dari accounts.json.
const CDP_URL_DEFAULT = process.env.CDP_URL || 'http://127.0.0.1:9222';
const DATA_DIR = path.join(__dirname, 'data');
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const ORDER_GET_RE = /fulfillment\/order\/get/i;
const GET_ALL_SELLERS_RE = /get_all_sellers/i;
const DASHBOARD_URL = 'https://seller-id.tokopedia.com/';
const wantUrl = (u) => /graphql|gql|\/order|getorder|order_?detail|fulfillment|get_all_sellers|\/api\//i.test(u);

// ---- Shopee ----
const SHOPEE_ORDER_RE = /order\/get_one_order/i;
const SHOPEE_PACKAGE_RE = /order\/get_package/i;
const SHOPEE_DASHBOARD = 'https://seller.shopee.co.id/portal/sale/order';
const DASHBOARDS = {
  tokopedia: DASHBOARD_URL,
  shopee: 'https://seller.shopee.co.id/',
  jakmall: 'https://www.jakmall.com/mitra/purchase-history?tab=all_status',
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ---- Multi-akun: baca accounts.json (opsional) ----
// Bila file tidak ada / rusak -> kembalikan [] (perilaku single-account lama).
function loadAccounts() {
  try {
    const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((a) => a && a.id)
      .map((a) => {
        // Terima "port" sebagai alternatif "cdpUrl". Validasi port harus integer > 0.
        const portNum = Number(a.port);
        const cdpUrl = a.cdpUrl ||
          (Number.isInteger(portNum) && portNum > 0 ? `http://127.0.0.1:${portNum}` : CDP_URL_DEFAULT);
        return {
          id: String(a.id),
          label: a.label || a.nama || String(a.id),
          cdpUrl,
          sellerId: (a.sellerId != null && a.sellerId !== '') ? String(a.sellerId) : null,
          profile: a.profile || null,
          platform: (() => {
            const p = String(a.platform || '').toLowerCase();
            if (/shopee/.test(p)) return 'shopee';
            if (/jakmall/.test(p)) return 'jakmall';
            if (/tiktok/.test(p)) return 'tiktok';
            return 'tokopedia';
          })(),
        };
      });
  } catch (_) {
    return [];
  }
}

// Resolusi akun -> { id, cdpUrl, sellerId }. Id kosong / tanpa accounts.json
// jatuh ke default (port 9222). Id tak dikenal -> lempar 'AKUN_TIDAK_DIKENAL'.
function resolveAccount(idOrNull) {
  const accounts = loadAccounts();
  if (!idOrNull || !accounts.length) {
    return { id: idOrNull || null, cdpUrl: CDP_URL_DEFAULT, sellerId: null, platform: 'tokopedia' };
  }
  const a = accounts.find((x) => x.id === String(idOrNull));
  if (!a) throw new Error('AKUN_TIDAK_DIKENAL');
  return { id: a.id, cdpUrl: a.cdpUrl, sellerId: a.sellerId, platform: a.platform || 'tokopedia' };
}

// Suntik seller_id ke URL order (untuk kasus 1 login banyak toko).
function injectSellerId(url, sellerId) {
  if (!sellerId) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('oec_seller_id', sellerId);
    u.searchParams.set('seller_id', sellerId);
    return u.toString();
  } catch (_) {
    return url;
  }
}

const portFromCdpUrl = (cdpUrl) => {
  const m = String(cdpUrl || '').match(/:(\d+)/);
  return m ? Number(m[1]) : 9222;
};

// Record akun lengkap (termasuk profile + port) — untuk launch browser.
function getAccountRecord(idOrNull) {
  const accounts = loadAccounts();
  if (!idOrNull || !accounts.length) {
    return {
      id: idOrNull || null, label: 'Default', cdpUrl: CDP_URL_DEFAULT,
      port: portFromCdpUrl(CDP_URL_DEFAULT), profile: '.vivaldi-profile', sellerId: null,
    };
  }
  const a = accounts.find((x) => x.id === String(idOrNull));
  if (!a) throw new Error('AKUN_TIDAK_DIKENAL');
  return { ...a, port: portFromCdpUrl(a.cdpUrl), profile: a.profile || '.vivaldi-profile', platform: a.platform || 'tokopedia' };
}

// ---- Tulis accounts.json ----
function saveAccounts(arr) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(arr, null, 2), 'utf8');
}

// Tambah akun baru: port & profil otomatis (port unik berikutnya, mulai 9222).
// platform opsional: 'tokopedia' (default) | 'shopee' | 'jakmall' | 'tiktok'.
function addAccount({ label, platform }) {
  const accounts = loadAccounts();
  // Port pertama = 9222 + profil .vivaldi-profile (pakai ulang sesi login yang sudah ada).
  let port = 9222;
  let profile = '.vivaldi-profile';
  let idx = 1;
  if (accounts.length) {
    const maxPort = accounts.reduce((m, a) => Math.max(m, portFromCdpUrl(a.cdpUrl)), 9221);
    port = maxPort + 1;
    idx = accounts.length + 1;
    profile = `.vivaldi-profile-${idx}`;
  }
  const plat = String(platform || '').toLowerCase();
  const knownPlat = ['shopee', 'jakmall', 'tiktok', 'tokopedia'].includes(plat) ? plat : null;
  // Untuk jakmall/tiktok pakai profil bertanda agar jelas & tak bentrok dengan tokopedia.
  if (knownPlat === 'jakmall') profile = `.vivaldi-jakmall${idx > 1 ? '-' + idx : ''}`;

  // id unik
  let baseId = (label || knownPlat || 'akun').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'akun';
  let id = baseId;
  let n = 2;
  while (accounts.some((a) => a.id === id)) { id = `${baseId}-${n++}`; }

  const rec = { id, label: label || `Akun ${idx}`, platform: knownPlat || 'tokopedia', port, profile };
  const raw = (() => { try { return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch (_) { return []; } })();
  const next = Array.isArray(raw) ? raw : [];
  next.push(rec);
  saveAccounts(next);
  return rec;
}

function removeAccount(id) {
  const raw = (() => { try { return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch (_) { return []; } })();
  const next = (Array.isArray(raw) ? raw : []).filter((a) => String(a.id) !== String(id));
  saveAccounts(next);
  return next;
}

// ---- Deteksi & luncurkan Vivaldi ----
function findVivaldi() {
  const candidates = [
    process.env.VIVALDI_PATH,
    path.join(process.env.LOCALAPPDATA || '', 'Vivaldi', 'Application', 'vivaldi.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Vivaldi', 'Application', 'vivaldi.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || '', 'Vivaldi', 'Application', 'vivaldi.exe'),
  ].filter(Boolean);
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return null;
}

// Luncurkan jendela Vivaldi untuk akun tertentu, langsung ke dashboard/login Tokopedia.
function launchVivaldi(account) {
  const vivaldi = findVivaldi();
  if (!vivaldi) throw new Error('VIVALDI_NOT_FOUND');
  const acc = getAccountRecord(account);
  const profileDir = path.isAbsolute(acc.profile) ? acc.profile : path.join(__dirname, acc.profile);
  const startUrl = DASHBOARDS[acc.platform] || DASHBOARD_URL;
  const args = [
    `--remote-debugging-port=${acc.port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    startUrl,
  ];
  const child = spawn(vivaldi, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return { port: acc.port, profile: profileDir };
}

// Set state jendela Vivaldi akun: 'minimized' (sembunyikan) / 'normal' (tampilkan).
// Scraping tetap jalan walau jendela minimized (CDP tidak butuh jendela terlihat).
function setWindowState(cdpUrl, windowState) {
  return new Promise((resolve, reject) => {
    (async () => {
      let ws = null;
      const cleanup = () => { try { if (ws) ws.close(); } catch (_) {} };
      try {
        const list = await (await fetch(`${cdpUrl}/json/list`)).json();
        const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && /^https?:/.test(t.url));
        if (!pages.length) throw new Error('NO_HTTP_TAB');
        const target = pages.find((t) => /tokopedia/i.test(t.url)) || pages[0];
        ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
        let nextId = 1;
        const pending = new Map();
        const send = (method, params = {}, to = 8000) => new Promise((res, rej) => {
          const id = nextId++;
          const t = setTimeout(() => { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, to);
          pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
          try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(t); rej(e); }
        });
        ws.on('message', (d) => {
          let msg; try { msg = JSON.parse(d.toString()); } catch (_) { return; }
          if (msg.id && pending.has(msg.id)) {
            const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
            msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
          }
        });
        await new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('ws open timeout')), 8000);
          ws.on('open', () => { clearTimeout(t); res(); });
          ws.on('error', (e) => { clearTimeout(t); rej(e); });
        });
        const w = await send('Browser.getWindowForTarget');
        await send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState } });
        await cleanup();
        resolve({ ok: true, windowState });
      } catch (e) { await cleanup(); reject(e); }
    })();
  });
}

// Cek sesi login: navigasi dashboard, tangkap get_all_sellers -> daftar toko.
// loggedIn = ada minimal satu toko.
async function getSellers(cdpUrl = CDP_URL_DEFAULT) {
  const { captured } = await cdpScrape(DASHBOARD_URL, cdpUrl, { stopRe: GET_ALL_SELLERS_RE, maxWaitMs: 12000 });
  const gas = captured.find((c) => GET_ALL_SELLERS_RE.test(c.url));
  const shops = [];
  const sd = gas && typeof gas.body === 'object' && gas.body.data && gas.body.data.sellers_data;
  if (sd) {
    Object.values(sd).forEach((entry) => {
      const map = (entry && entry.global_seller && entry.global_seller.seller_map) || [];
      map.forEach((m) => shops.push({ sellerId: m.seller_id, shopName: m.shop_name, region: m.region }));
    });
  }
  return { loggedIn: shops.length > 0, shops };
}

function normalizeInput(input) {
  input = String(input || '').trim();
  let orderNo = '';
  let url = '';
  if (/^https?:\/\//i.test(input)) {
    url = input;
    try {
      const u = new URL(input);
      orderNo = u.searchParams.get('order_no') || u.searchParams.get('order_id') ||
        (input.match(/\d{6,}/) || [''])[0];
    } catch (_) { orderNo = (input.match(/\d{6,}/) || [''])[0]; }
  } else {
    orderNo = (input.match(/\d{5,}/) || [input])[0];
    url = `https://seller-id.tokopedia.com/order/detail?order_no=${encodeURIComponent(orderNo)}`;
  }
  return { url, orderNo };
}

async function checkCdp(cdpUrl = CDP_URL_DEFAULT) {
  try {
    const r = await fetch(cdpUrl + '/json/version', { method: 'GET' });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status };
    const j = await r.json();
    return { ok: true, browser: j.Browser, userAgent: j['User-Agent'] };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---- Parser data order Tokopedia/TikTok Shop ----
// sku_display_status = status tampilan ke seller (akurat)
// main_order_status  = kode fulfillment level order (tetap 103 meski sudah selesai)
const STATUS_MAP = {
  100: 'Belum bayar', 103: 'Perlu dikirim', 105: 'Perlu dikirim',
  110: 'Menunggu pickup', 111: 'Perlu dikirim', 112: 'Dikirim sebagian',
  114: 'Dalam pengiriman', 115: 'Dalam pengiriman', 120: 'Selesai',
  130: 'Selesai', 140: 'Dibatalkan',
};
const fmtPrice = (p) => {
  if (p == null) return '';
  if (typeof p === 'object') return p.format_price || p.price_val || '';
  return p;
};
const tsToDate = (s) => {
  if (!s) return '';
  let n = Number(s);
  if (!n) return '';
  const ms = String(Math.trunc(n)).length > 10 ? n : n * 1000;
  try { return new Date(ms).toLocaleString('id-ID'); } catch (_) { return ''; }
};

// Format DD/MM/YYYY HH:mm:ss seperti CSV Tokopedia
const tsToTokopediaDate = (s) => {
  if (!s) return '';
  let n = Number(s);
  if (!n) return '';
  const ms = String(Math.trunc(n)).length > 10 ? n : n * 1000;
  try {
    const d = new Date(ms);
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch (_) { return ''; }
};

const rawPrice = (p) => {
  if (p == null) return '';
  if (typeof p === 'object') return p.price_val || '';
  return String(p);
};

function parseOrder(body, orderNo) {
  const root = body && body.data && body.data.main_order && body.data.main_order['0'];
  if (!root) return null;

  const tom = root.trade_order_module || {};
  const pm = root.price_module || {};
  const del = (root.delivery_module || [])[0] || {};
  const fm = (root.fulfillment_module || [])[0] || {};
  const bim = root.buyer_info_module || {};
  const sa = bim.shipping_address || {};
  const bmap = {};
  (sa.items || []).forEach((it) => { bmap[it.key] = it.value; });
  const districts = (sa.districts || []).map((d) => d.name).filter(Boolean);
  const skus = root.sku_module || root.fulfill_line_module || [];
  const st = (root.order_status_module || [])[0] || {};
  // sku_display_status = status tampilan akurat; main_order_status tetap 103 meski sudah selesai
  const code = st.sku_display_status != null ? st.sku_display_status : st.main_order_status;

  const lsi = del.logistics_service_info || {};
  // platform: 7 = TikTok Shop, lainnya = Tokopedia
  const purchaseChannel = tom.platform === 7 ? 'TikTok' : 'Tokopedia';

  return {
    order_no: root.main_order_id || orderNo,
    status_code: code,
    status: (STATUS_MAP[code] || 'tidak diketahui') + (code != null ? ` [kode ${code}]` : ''),
    sub_status_code: st.main_sub_order_status != null ? st.main_sub_order_status : '',
    created: tsToDate(tom.create_time),
    paid: tsToDate(tom.payment_time),
    pay_method: tom.pay_method || '',
    buyer_name: bmap.name || '',
    buyer_phone: bmap.plain_phone || bmap.phone || '',
    buyer_username: bim.buyer_nickname || '',
    address: bmap.address || '',
    address_detail: bmap.address_detail || '',
    province: districts[0] || '',
    regency: districts[1] || '',
    district: districts[2] || '',
    village: districts[3] || '',
    region: districts.join(', '),
    courier: lsi.logistics_service_name || '',
    delivery_option: lsi.logistics_service_level || lsi.logistics_service_name || '',
    tracking_no: del.tracking_no || del.last_tracking_no || '',
    warehouse: del.warehouse_name || '',
    weight_gram: ((del.pkg_attr || {}).weight || {}).weight || '',
    package_id: del.receipt_id || fm.fulfill_unit_id || '',
    purchase_channel: purchaseChannel,
    rts_time: tsToDate(fm.rts_time),
    sub_total: fmtPrice(pm.sub_total),
    shipping_fee: fmtPrice(pm.shipping_fee),
    shipping_origin_fee: fmtPrice(pm.shipping_origin_fee),
    shipping_fee_discount_seller: fmtPrice(pm.shipping_fee_discount_seller),
    shipping_fee_discount_platform: fmtPrice(pm.shipping_fee_discount_platform),
    platform_discount: fmtPrice(pm.platform_discount_total),
    seller_discount: fmtPrice(pm.seller_discount_total),
    payment_discount: fmtPrice(pm.payment_discount),
    buyer_service_fee: fmtPrice(pm.buyer_service_fee),
    grand_total: fmtPrice(pm.grand_total),
    // Field raw (angka saja) untuk export CSV format Tokopedia
    _raw: {
      create_time: tom.create_time,
      payment_time: tom.payment_time,
      rts_time: fm.rts_time,
      shipping_fee: rawPrice(pm.shipping_fee),
      shipping_origin_fee: rawPrice(pm.shipping_origin_fee),
      shipping_fee_discount_seller: rawPrice(pm.shipping_fee_discount_seller),
      shipping_fee_discount_platform: rawPrice(pm.shipping_fee_discount_platform),
      platform_discount: rawPrice(pm.platform_discount_total),
      seller_discount: rawPrice(pm.seller_discount_total),
      payment_discount: rawPrice(pm.payment_discount),
      buyer_service_fee: rawPrice(pm.buyer_service_fee),
      grand_total: rawPrice(pm.grand_total),
    },
    products: skus.map((s) => ({
      sku_id: s.sku_id || '',
      nama: s.product_name || '',
      varian: s.sku_name || '',
      sku: s.seller_sku_name || '',
      qty: s.quantity != null ? s.quantity : '',
      harga_satuan: fmtPrice(s.sku_unit_price),
      subtotal: fmtPrice(s.sku_total_price),
      _raw_unit_price: rawPrice(s.sku_unit_price),
      _raw_total_price: rawPrice(s.sku_total_price),
    })),
  };
}

// ---- Shopee: normalisasi input & parser ----
// Shopee detail URL pakai order_id internal (bukan order_sn). Terima URL atau order_id.
function normalizeShopeeInput(input) {
  input = String(input || '').trim();
  let orderId = '';
  let orderSn = '';
  let url = '';
  if (/^https?:\/\//i.test(input)) {
    url = input;
    const m = input.match(/\/order\/(\d{6,})/);
    if (m) orderId = m[1];
  } else if (/^\d{6,}$/.test(input)) {
    orderId = input;
  } else {
    orderSn = input; // alphanumeric order_sn -> tak bisa langsung jadi URL detail
  }
  if (orderId && !url) url = `https://seller.shopee.co.id/portal/sale/order/${orderId}`;
  return { url, orderId, orderSn };
}

const fmtRp = (n) => {
  if (n == null || n === '') return '';
  const v = Number(n);
  if (!isFinite(v)) return '';
  return 'Rp' + Math.round(v).toLocaleString('id-ID');
};

// Ekstrak provinsi dari string alamat Shopee (token sebelum ", ID,").
function shopeeRegion(addr) {
  if (!addr) return '';
  const parts = String(addr).split(',').map((s) => s.trim());
  const idx = parts.findIndex((p) => /^ID$/i.test(p));
  if (idx > 0) {
    const prov = parts[idx - 1] || '';
    const city = parts[idx - 3] || '';
    return [prov, city].filter(Boolean).join(', ');
  }
  return '';
}

// Pisahkan kota dan provinsi dari string alamat Shopee
function shopeeCityProv(addr) {
  if (!addr) return { city: '', province: '' };
  const parts = String(addr).split(',').map((s) => s.trim());
  const idx = parts.findIndex((p) => /^ID$/i.test(p));
  if (idx >= 3) return { city: parts[idx - 3] || '', province: parts[idx - 1] || '' };
  return { city: '', province: '' };
}

const SHOPEE_PAY_MAP = {
  1: 'COD', 2: 'ShopeePay', 3: 'Kartu Kredit', 4: 'Indomaret',
  5: 'Alfamart', 6: 'Online Payment', 7: 'SeaBank', 10: 'QRIS', 15: 'SPaylater',
};

function parseShopeeOrder(captured) {
  const get = (re) => captured.find((c) => re.test(c.url) && c.body && typeof c.body === 'object');
  const one = get(SHOPEE_ORDER_RE);
  if (!one || !one.body.data) return null;
  const d = one.body.data;

  // Resi & kurir dari get_package
  let tracking = '';
  const pkg = get(SHOPEE_PACKAGE_RE);
  if (pkg && pkg.body.data && pkg.body.data.order_info) {
    const p = (pkg.body.data.order_info.package_list || [])[0] || {};
    tracking = p.third_party_tn || p.consignment_no || '';
  }

  const items = d.order_items || [];
  const statusText = (d.status_info && d.status_info.status) || ('kode ' + d.status);
  const payCode = d.payment_method != null ? d.payment_method : null;
  const { city, province } = shopeeCityProv(d.shipping_address);

  const products = items.map((it) => {
    const unit = Number(it.order_price || 0);
    const qty = Number(it.amount || 1);
    const wg = Math.round(Number((it.item_model || {}).weight || (it.product || {}).weight || 0) / 1000);
    return {
      sku_id: String(it.item_id || ''),
      nama: (it.product || {}).name || '',
      varian: (it.item_model || {}).name || '',
      sku: (it.item_model || {}).sku || (it.product || {}).sku || '',
      qty: it.amount != null ? it.amount : '',
      harga_satuan: fmtRp(unit),
      subtotal: fmtRp(unit * qty),
      weight_gram: wg,
      _raw_unit_price: String(it.order_price || ''),
      _raw_total_price: String(unit * qty),
    };
  });

  const totalQty = products.reduce((s, it) => s + Number(it.qty || 0), 0);
  const totalWeightGram = products.reduce((s, it) => s + (it.weight_gram * Number(it.qty || 1)), 0);

  return {
    platform: 'shopee',
    order_no: d.order_sn || '',
    order_id: String(d.order_id || ''),
    status_code: d.status,
    status: statusText,
    created: tsToDate(d.create_time),
    paid: tsToDate(d.complete_time),
    pay_method: payCode != null ? (SHOPEE_PAY_MAP[payCode] || ('kode ' + payCode)) : '',
    buyer_name: d.buyer_address_name || '',
    buyer_phone: d.buyer_address_phone || '',
    buyer_username: (d.buyer_user || {}).user_name || '',
    address: d.shipping_address || '',
    city,
    province,
    region: shopeeRegion(d.shipping_address),
    courier: d.actual_carrier || d.fulfillment_carrier_name || d.checkout_carrier_name || '',
    tracking_no: tracking,
    warehouse: '',
    weight_gram: totalWeightGram > 0 ? totalWeightGram + ' gr' : '',
    sub_total: fmtRp(d.price_before_discount),
    shipping_fee: fmtRp(d.shipping_fee),
    shipping_origin_fee: '',
    platform_discount: '',
    seller_discount: '',
    grand_total: fmtRp(d.total_price),
    remark: d.remark || '',
    seller_note: d.note || '',
    // Timestamp mentah untuk format CSV Shopee
    create_ts: d.create_time || 0,
    complete_ts: d.complete_time || 0,
    ship_by_date_ts: d.ship_by_date || 0,
    shipping_confirm_ts: d.shipping_confirm_time || 0,
    payment_method_code: payCode,
    order_type_code: d.order_type || 0,
    total_qty: totalQty,
    total_weight_gram: totalWeightGram,
    _raw: {
      create_time: d.create_time,
      payment_time: d.complete_time,
      grand_total: String(d.total_price != null ? d.total_price : ''),
      shipping_fee: String(d.shipping_fee != null ? d.shipping_fee : ''),
      shipping_origin_fee: '', platform_discount: '', seller_discount: '',
      payment_discount: '', buyer_service_fee: '',
    },
    products,
  };
}

// ---- Helper: jalankan fetch dari konteks browser (pakai cookie/sesi browser) ----
// Berguna untuk Shopee: API terikat ke device; fetch dari browser = otomatis authenticated.
async function fetchInBrowser(targetUrl, cdpUrl, opts = {}) {
  const list = await (await fetch(`${cdpUrl}/json/list`)).json();
  const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && /^https?:/.test(t.url));
  if (!pages.length) throw new Error('NO_HTTP_TAB');
  const host = (() => { try { return new URL(targetUrl).host; } catch (_) { return ''; } })();
  const target = (host && pages.find((t) => t.url.includes(host)))
    || pages.find((t) => /shopee/i.test(t.url)) || pages[0];
  try { await fetch(`${cdpUrl}/json/activate/${target.id}`); } catch (_) {}
  await new Promise((r) => setTimeout(r, 150));

  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  let nextId = 1;
  const pending = new Map();
  ws.on('message', (d) => {
    let msg; try { msg = JSON.parse(d.toString()); } catch (_) { return; }
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    }
  });
  const send = (method, params = {}, to = 15000) => new Promise((res, rej) => {
    const id = nextId++;
    const t = setTimeout(() => { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, to);
    pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
    try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(t); rej(e); }
  });
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws open timeout')), 10000);
      ws.on('open', () => { clearTimeout(t); res(); });
      ws.on('error', (e) => { clearTimeout(t); rej(e); });
    });
    // opts.method = 'POST', opts.body = object -> JSON POST; default = GET
    const method = (opts && opts.method) || 'GET';
    const bodyJson = (opts && opts.body) ? JSON.stringify(opts.body) : null;
    const fetchOptsInner = method === 'POST'
      ? `{method:'POST',credentials:'include',headers:{'Content-Type':'application/json;charset=UTF-8'},body:${JSON.stringify(bodyJson)}}`
      : `{credentials:'include'}`;
    // Inject SPC_CDS anti-CSRF token dari cookie page ke URL (Shopee membutuhkan ini di semua API call)
    const expr = `(async()=>{
      let url=${JSON.stringify(targetUrl)};
      try{
        const m=document.cookie.match(/SPC_CDS=([^;\\s]+)/);
        const t=m?m[1]:(typeof localStorage!=='undefined'?localStorage.getItem('SPC_CDS')||'':'');
        if(t&&!url.includes('SPC_CDS')){url+=(url.includes('?')?'&':'?')+'SPC_CDS='+t+'&SPC_CDS_VER=2';}
      }catch(e){}
      const r=await fetch(url,${fetchOptsInner});
      return await r.text();
    })()`;
    const ev = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    const text = ev && ev.result && ev.result.value;
    if (!text) throw new Error('FETCH_IN_BROWSER_EMPTY');
    try { return JSON.parse(text); } catch (_) { return text; }
  } finally {
    try { ws.close(); } catch (_) {}
  }
}

// ---- Inti CDP: buka tab khusus, navigasi, tangkap respons ----
// cdpUrl = base endpoint Vivaldi debug akun terpilih (default port 9222).
// opts.stopRe = pola URL yang menandai data target sudah tertangkap (default order/get).
// opts.maxWaitMs = batas tunggu maksimum.
function cdpScrape(url, cdpUrl = CDP_URL_DEFAULT, opts = {}) {
  const stopRe = opts.stopRe || ORDER_GET_RE;
  const maxWaitMs = opts.maxWaitMs || 15000;
  return new Promise((resolve, reject) => {
    (async () => {
      let ws = null;
      const cleanup = () => { try { if (ws) ws.close(); } catch (_) {} };
      try {
        const list = await (await fetch(`${cdpUrl}/json/list`)).json();
        const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && /^https?:/.test(t.url));
        if (!pages.length) throw new Error('NO_HTTP_TAB');
        // Pilih tab dengan host yang sama dengan URL target (Shopee/Tokopedia), lalu fallback.
        const host = (() => { try { return new URL(url).host; } catch (_) { return ''; } })();
        const target = (host && pages.find((t) => t.url.includes(host)))
          || pages.find((t) => /tokopedia|shopee/i.test(t.url)) || pages[0];
        // Foreground-kan tab agar tidak ke-throttle (cegah Network.enable hang di profil banyak tab).
        try { await fetch(`${cdpUrl}/json/activate/${target.id}`); } catch (_) {}
        await new Promise((r) => setTimeout(r, 600));
        ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 268435456 });

        let nextId = 1;
        const pending = new Map();
        const send = (method, params = {}, timeoutMs = 10000) =>
          new Promise((res, rej) => {
            const id = nextId++;
            const to = setTimeout(() => { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, timeoutMs);
            pending.set(id, {
              res: (v) => { clearTimeout(to); res(v); },
              rej: (e) => { clearTimeout(to); rej(e); },
            });
            try { ws.send(JSON.stringify({ id, method, params })); }
            catch (e) { clearTimeout(to); pending.delete(id); rej(e); }
          });

        const respMeta = new Map();
        const captured = [];
        let gotTarget = false;

        ws.on('message', async (data) => {
          let msg;
          try { msg = JSON.parse(data.toString()); } catch (_) { return; }
          if (msg.id && pending.has(msg.id)) {
            const { res, rej } = pending.get(msg.id);
            pending.delete(msg.id);
            msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
            return;
          }
          if (msg.method === 'Network.responseReceived') {
            const rr = msg.params.response;
            if (wantUrl(rr.url)) respMeta.set(msg.params.requestId, { url: rr.url, status: rr.status });
          } else if (msg.method === 'Network.loadingFinished') {
            const meta = respMeta.get(msg.params.requestId);
            if (!meta) return;
            respMeta.delete(msg.params.requestId);
            try {
              const b = await send('Network.getResponseBody', { requestId: msg.params.requestId });
              const text = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body;
              let json = null;
              try { json = JSON.parse(text); } catch (_) {}
              captured.push({ url: meta.url, status: meta.status, body: json !== null ? json : text.slice(0, 2000) });
              if (stopRe.test(meta.url)) gotTarget = true;
            } catch (_) {}
          }
        });

        await new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('ws open timeout')), 10000);
          ws.on('open', () => { clearTimeout(to); res(); });
          ws.on('error', (e) => { clearTimeout(to); rej(e); });
        });
        // Network.enable dengan retry (kuirk Vivaldi: kadang perlu beberapa kali / tab throttled).
        let netOk = false;
        for (let a = 0; a < 3 && !netOk; a++) {
          try { await send('Network.enable', {}, 15000); netOk = true; }
          catch (_) { await new Promise((r) => setTimeout(r, 1200)); }
        }
        if (!netOk) throw new Error('NETWORK_ENABLE_FAILED');
        try { await send('Page.enable'); } catch (_) {}
        try { await send('Page.navigate', { url }); } catch (_) {}

        // Tunggu sampai data target tertangkap.
        // Begitu tertangkap, tunggu sebentar lalu keluar — tidak perlu tunggu 50+ API lain.
        const start = Date.now();
        while (Date.now() - start < maxWaitMs) {
          await new Promise((r) => setTimeout(r, 300 + Math.random() * 200));
          if (gotTarget) break;
        }
        // Jeda singkat setelah capture agar body response selesai tertulis (acak 0.4–0.9 dtk)
        if (gotTarget) await new Promise((r) => setTimeout(r, 400 + Math.random() * 500));

        let title = '';
        try {
          const ev = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
          title = (ev.result && ev.result.value) || '';
        } catch (_) {}

        await cleanup();
        resolve({ captured, title, gotTarget });
      } catch (e) {
        await cleanup();
        reject(e);
      }
    })();
  });
}

async function scrapeOrder(input, account = null) {
  ensureDataDir();
  const { cdpUrl, sellerId, id: accountId, platform } = resolveAccount(account);
  if (platform === 'shopee') return scrapeShopeeOrder(input, cdpUrl, accountId);

  let { url, orderNo } = normalizeInput(input);
  url = injectSellerId(url, sellerId);
  const { captured, title } = await cdpScrape(url, cdpUrl);

  const orderGet = captured.find((c) => ORDER_GET_RE.test(c.url));
  const parsed = orderGet && typeof orderGet.body === 'object' ? parseOrder(orderGet.body, orderNo) : null;
  // Tangkap pesan error dari API Tokopedia (mis. "Izin diperlukan" kode 98001008)
  const apiError = (orderGet && typeof orderGet.body === 'object' && !orderGet.body.data)
    ? (orderGet.body.message || null) : null;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `order-${orderNo || 'unknown'}-${stamp}.json`;
  fs.writeFileSync(
    path.join(DATA_DIR, fileName),
    JSON.stringify({ scrapedAt: new Date().toISOString(), platform: 'tokopedia', account: accountId, orderNo, url, title, captured }, null, 2),
    'utf8'
  );

  return {
    ok: true,
    platform: 'tokopedia',
    account: accountId,
    orderNo,
    url,
    title,
    capturedCount: captured.length,
    matched: !!orderGet,
    apiError,
    parsed,
    rawOrderGet: orderGet ? orderGet.body : null,
    endpoints: captured.map((c) => ({ url: c.url, status: c.status, json: typeof c.body === 'object' })),
    savedFile: fileName,
  };
}

async function scrapeShopeeOrderBySn(orderSn, cdpUrl, accountId) {
  const base = 'https://seller.shopee.co.id';

  // Langkah 1: Cari order_id dari order_sn via search_order_list_index
  // Format body didapat dari capture request Shopee frontend yang sebenarnya
  let orderId = '';
  const searchPayload = {
    order_list_tab: 100, entity_type: 1,
    pagination: { from_page_number: 1, page_number: 1, page_size: 40 },
    filter: { fulfillment_type: 0, is_drop_off: 0, fulfillment_source: 0, action_filter: 0 },
    search_param: { keyword: orderSn, category: 1 },
    sort: { sort_type: 3, ascending: false },
  };
  const searchBody = await fetchInBrowser(`${base}/api/v3/order/search_order_list_index`, cdpUrl,
    { method: 'POST', body: searchPayload });
  const indexList = searchBody && searchBody.data && searchBody.data.index_list;
  if (Array.isArray(indexList) && indexList.length > 0) {
    orderId = String(indexList[0].order_id || '');
  }
  if (!orderId) {
    const msg = (searchBody && searchBody.message) || 'order_sn tidak ditemukan';
    throw new Error(`Shopee: order_sn "${orderSn}" tidak ditemukan (${msg}). Pesanan lebih dari 2 tahun tidak bisa dicari.`);
  }

  // Langkah 2: Ambil detail + package secara paralel (hemat 1–3 detik per order)
  const [orderBody, packageBody] = await Promise.all([
    fetchInBrowser(`${base}/api/v3/order/get_one_order?order_id=${orderId}`, cdpUrl),
    fetchInBrowser(`${base}/api/v3/order/get_package?order_id=${orderId}`, cdpUrl).catch(() => null),
  ]);
  if (!orderBody || !orderBody.data) {
    const msg = (orderBody && orderBody.message) || 'Data tidak ditemukan';
    throw new Error(`Shopee order_id "${orderId}" gagal: ${msg}`);
  }
  if (!orderId) orderId = String(orderBody.data.order_id || '');
  const captured = [
    { url: `${base}/api/v3/order/get_one_order?order_sn=${orderSn}`, status: 200, body: orderBody },
    ...(packageBody ? [{ url: `${base}/api/v3/order/get_package?order_id=${orderId}`, status: 200, body: packageBody }] : []),
  ];
  const parsed = parseShopeeOrder(captured);
  const orderNo = (parsed && parsed.order_no) || orderSn;
  const detailUrl = orderId ? `${base}/portal/sale/order/${orderId}` : `${base}/portal/sale/order`;

  ensureDataDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `shopee-order-${orderNo}-${stamp}.json`;
  fs.writeFileSync(path.join(DATA_DIR, fileName),
    JSON.stringify({ scrapedAt: new Date().toISOString(), platform: 'shopee', account: accountId, orderId, orderSn, captured }, null, 2), 'utf8');
  return {
    ok: true, platform: 'shopee', account: accountId, orderNo, url: detailUrl, title: '',
    capturedCount: captured.length, matched: true, apiError: null, parsed,
    rawOrderGet: orderBody,
    endpoints: captured.map((c) => ({ url: c.url, status: c.status, json: typeof c.body === 'object' })),
    savedFile: fileName,
  };
}

async function scrapeShopeeOrder(input, cdpUrl, accountId) {
  const { url, orderId, orderSn } = normalizeShopeeInput(input);
  // Input adalah order_sn (alfanumerik, tanpa order_id) → fetch langsung via browser
  if (!url) return scrapeShopeeOrderBySn(orderSn, cdpUrl, accountId);

  const { captured, title } = await cdpScrape(url, cdpUrl, { stopRe: SHOPEE_ORDER_RE, maxWaitMs: 18000 });

  const orderGet = captured.find((c) => SHOPEE_ORDER_RE.test(c.url));
  const parsed = (orderGet && typeof orderGet.body === 'object') ? parseShopeeOrder(captured) : null;
  const orderNo = (parsed && parsed.order_no) || orderId;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `shopee-order-${orderNo || orderId || 'unknown'}-${stamp}.json`;
  fs.writeFileSync(
    path.join(DATA_DIR, fileName),
    JSON.stringify({ scrapedAt: new Date().toISOString(), platform: 'shopee', account: accountId, orderId, url, title, captured }, null, 2),
    'utf8'
  );

  return {
    ok: true,
    platform: 'shopee',
    account: accountId,
    orderNo,
    url,
    title,
    capturedCount: captured.length,
    matched: !!orderGet,
    apiError: null,
    parsed,
    rawOrderGet: orderGet ? orderGet.body : null,
    endpoints: captured.map((c) => ({ url: c.url, status: c.status, json: typeof c.body === 'object' })),
    savedFile: fileName,
  };
}

module.exports = {
  scrapeOrder, checkCdp, normalizeInput, parseOrder,
  normalizeShopeeInput, parseShopeeOrder,
  loadAccounts, resolveAccount, getAccountRecord,
  addAccount, removeAccount, launchVivaldi, findVivaldi, getSellers, setWindowState,
};
