'use strict';

// Scraper Jakarta Notebook (jakartanotebook.com) berdasarkan Kode SKU.
// Situs publik berbasis Next.js — data ada di JSON __NEXT_DATA__ (Apollo state),
// jadi cukup HTTP fetch biasa (tanpa Vivaldi/CDP).
//
// Alur: search?key=<SKU> -> dapat URL produk -> fetch halaman detail ->
// ambil Product + ProductSKU dari Apollo state -> petakan ke format Master Product.

const https = require('https');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const BASE = 'https://www.jakartanotebook.com';

// Terjemahan warna umum agar selaras dengan gaya Master (Bahasa Indonesia).
const COLOR_ID = {
  black: 'Hitam', white: 'Putih', red: 'Merah', blue: 'Biru', green: 'Hijau',
  yellow: 'Kuning', grey: 'Abu-abu', gray: 'Abu-abu', silver: 'Silver', gold: 'Gold',
  pink: 'Pink', purple: 'Ungu', orange: 'Oranye', brown: 'Cokelat', navy: 'Navy',
  'rose gold': 'Rose Gold', transparent: 'Transparan', clear: 'Bening', multicolor: 'Multiwarna',
};
function colorId(name) {
  if (!name) return '';
  return COLOR_ID[String(name).trim().toLowerCase()] || name;
}

function fetchHtml(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Terlalu banyak redirect'));
    const req = https.get(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'id-ID,id;q=0.9' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = res.headers.location.startsWith('http') ? res.headers.location : BASE + res.headers.location;
        return resolve(fetchHtml(next, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let b = ''; res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Timeout 30s')));
  });
}

function parseNextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Struktur halaman berubah (__NEXT_DATA__ tidak ada)');
  return JSON.parse(m[1]);
}

function getApollo(nextData) {
  const a = nextData && nextData.props && nextData.props.pageProps && nextData.props.pageProps.apolloState;
  if (!a) throw new Error('apolloState tidak ditemukan');
  return a;
}

// Ambil daftar produk dari hasil pencarian (urut sesuai relevansi).
function searchProducts(apollo) {
  return Object.keys(apollo)
    .filter((k) => k.startsWith('ProductList:'))
    .map((k) => apollo[k])
    .filter((v) => v && v.__typename === 'ProductList');
}

// Petakan satu SKU di halaman detail ke baris format Master.
function mapDetail(apollo, sku, fallbackList) {
  const skuObj = apollo['ProductSKU:' + sku];
  const prod = Object.values(apollo).find(
    (v) => v && v.__typename === 'Product' && Array.isArray(v.skus) &&
      v.skus.some((s) => s.__ref === 'ProductSKU:' + sku)
  );

  const name = (prod && prod.name) || (fallbackList && fallbackList.group && fallbackList.group.name) || '';
  const slug = (skuObj && skuObj.slug) || '';
  const link = (fallbackList && fallbackList.url) || (slug ? `${BASE}/p/${slug}` : '');

  // Harga: bottom = harga jual; top = harga coret.
  const priceObj = (skuObj && skuObj.prices && skuObj.prices[0]) || (fallbackList && fallbackList.price) || null;
  const harga = priceObj ? (priceObj.bottom != null ? priceObj.bottom : '') : '';
  const hargaCoret = priceObj ? (priceObj.top != null ? priceObj.top : '') : '';

  // Berat (gr): Product.weight (kg -> gr).
  let beratGr = '';
  if (prod && prod.weight && prod.weight.value != null) {
    beratGr = Math.round(prod.weight.value * (prod.weight.unit === 'kg' ? 1000 : 1));
  }

  // Volume kemasan: panjang x lebar x tinggi (cm).
  let volume = '';
  if (skuObj && skuObj.volume) {
    const v = skuObj.volume;
    if (v.length || v.width || v.height) volume = `${v.length || 0}x${v.width || 0}x${v.height || 0}`;
  }

  // Varian: dimensi 1 = Warna (color), dimensi 2+ = variantValues (label dari ProductVariant.options).
  const variantDefs = ((prod && prod.variants) || []).map((r) => apollo[r.__ref]).filter(Boolean);
  const labelFor = (val) => {
    for (const vd of variantDefs) {
      for (const opt of (vd.options || [])) {
        if (opt.value === val) return opt.label || '';
        for (const sub of (opt.options || [])) if (sub.value === val) return sub.label || '';
      }
    }
    return '';
  };
  const dims = [];
  if (skuObj && skuObj.color && skuObj.color.name) dims.push({ name: 'Warna', value: colorId(skuObj.color.name) });
  for (const vv of ((prod && prod.variantValues) || [])) {
    if (vv && vv.value) dims.push({ name: labelFor(vv.value) || 'Varian', value: vv.value });
  }

  // Status stok: jumlahkan sisa stok semua cabang.
  let totalStock = 0;
  if (skuObj && Array.isArray(skuObj.stocks)) {
    for (const s of skuObj.stocks) if (s.stockRemaining > 0) totalStock += s.stockRemaining;
  }
  const aktif = !skuObj || skuObj.isActive !== false;
  const status = !aktif ? 'Nonaktif' : (totalStock > 0 ? 'Stok tersedia' : 'Habis');

  const detail = prod && prod.detail && apollo[prod.detail.__ref];
  const brand = detail && detail.brand ? detail.brand.name : '';

  return {
    sku,
    nama: name,
    link,
    varian1Name: dims[0] ? dims[0].name : '',
    varian1Val: dims[0] ? dims[0].value : '',
    varian2Name: dims[1] ? dims[1].name : '',
    varian2Val: dims[1] ? dims[1].value : '',
    harga,
    hargaCoret,
    berat_gr: beratGr,
    volume_cm: volume,
    status,
    totalStock,
    brand,
  };
}

// Scrape satu SKU -> objek baris Master (atau lempar error bila tidak ketemu).
async function scrapeJaknotSku(sku) {
  sku = String(sku).trim();
  if (!sku) throw new Error('SKU kosong');

  // 1. Cari produk via search
  const searchHtml = await fetchHtml(`${BASE}/search?key=${encodeURIComponent(sku)}`);
  const sApollo = getApollo(parseNextData(searchHtml));
  const results = searchProducts(sApollo);
  // Cocokkan SKU persis dulu; kalau tidak ada, ambil hasil pertama.
  const exact = sApollo['ProductList:' + sku];
  const listItem = exact || results[0];
  if (!listItem || !listItem.url) {
    const err = new Error('SKU tidak ditemukan di Jakarta Notebook');
    err.code = 'NOT_FOUND';
    throw err;
  }

  // 2. Buka halaman detail untuk berat, volume, varian lengkap
  const detailHtml = await fetchHtml(listItem.url);
  const dApollo = getApollo(parseNextData(detailHtml));

  // Detail memakai SKU dari URL bila berbeda dari yang dicari (mis. search redirect ke varian default).
  const skuInDetail = dApollo['ProductSKU:' + sku] ? sku
    : (Object.keys(dApollo).find((k) => k.startsWith('ProductSKU:')) || ('ProductSKU:' + sku)).replace('ProductSKU:', '');

  const row = mapDetail(dApollo, skuInDetail, listItem);
  row.sku = sku; // pertahankan SKU yang diminta
  row.ok = true;
  return row;
}

module.exports = { scrapeJaknotSku };
