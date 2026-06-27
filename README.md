# ScrapWeb — Scraper Pesanan Tokopedia Seller

Web app lokal untuk mengambil data pesanan dari **Tokopedia Seller** memakai
**sesi login Vivaldi Anda sendiri** (tanpa menyalin cookie / password).

## Cara kerja singkat

1. Vivaldi dijalankan dengan mode "remote debugging" (port 9222) lewat file `.bat`.
2. Anda login Tokopedia Seller **sekali** di jendela itu — sesinya tersimpan.
3. Aplikasi menyambung ke Vivaldi, membuka halaman order, dan menangkap data
   asli dari API-nya, lalu menampilkannya rapi + bisa diunduh JSON/CSV.

## Cara pakai (pertama kali)

```
1. Install dependensi (sekali saja):
   buka terminal di folder ini, jalankan:
       npm install

2. Jalankan Vivaldi mode debug:
   klik dua kali:  start-vivaldi-debug.bat
   -> jendela Vivaldi terbuka. LOGIN ke Tokopedia Seller di situ.
   -> biarkan jendela Vivaldi tetap terbuka.

3. Jalankan aplikasi:
   di terminal:  npm start
   -> buka browser ke  http://localhost:3000
```

## Cara pakai (selanjutnya)

- Jalankan `start-vivaldi-debug.bat` (tidak perlu login lagi, sesi tersimpan).
- Jalankan `npm start`, buka `http://localhost:3000`.
- Tempel **nomor order** atau **URL lengkap**, klik **Ambil Data**.

## Output

- Tabel ringkasan di layar (pembeli, status, produk, total, dll).
- Tombol **Download JSON** dan **Download CSV**.
- JSON mentah lengkap otomatis tersimpan di folder `data/`.

## Catatan

- Indikator hijau "Vivaldi terhubung" di kanan atas = siap dipakai.
  Jika merah: jalankan dulu `start-vivaldi-debug.bat`.
- Parser ringkasan bersifat heuristik. Jika ada field yang belum terbaca,
  buka JSON mentah di `data/` — strukturnya bisa dipakai untuk menyempurnakan
  parser di `scraper.js` (fungsi `extractSummary`).
- Gunakan hanya untuk data pesanan **milik akun Anda sendiri**. Scraping otomatis
  bisa bertentangan dengan Syarat & Ketentuan Tokopedia — pakai secukupnya.

## Ubah path Vivaldi

Default: `C:\Users\amirp\AppData\Local\Vivaldi\Application\vivaldi.exe`.
Jika beda, edit baris `set "VIVALDI=..."` di `start-vivaldi-debug.bat`.
