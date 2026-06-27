@echo off
chcp 65001 >nul
title ScrapWeb - Vivaldi Debug (Semua Akun)

REM ============================================================
REM  Membuka beberapa jendela Vivaldi sekaligus, satu per akun.
REM  Tiap akun = PORT berbeda + PROFIL berbeda (login terpisah).
REM
REM  Samakan daftar di bawah ini dengan accounts.json:
REM    port di sini  ==  "port"/"cdpUrl" di accounts.json
REM
REM  Tambah/kurangi baris "call" sesuai jumlah akun Anda.
REM ============================================================

echo Membuka semua akun Vivaldi...
echo.

REM --- Akun 1 (default, port 9222) ---
call "%~dp0start-vivaldi-debug.bat" 9222 .vivaldi-profile

REM --- Akun 2 (port 9223) ---
call "%~dp0start-vivaldi-debug.bat" 9223 .vivaldi-profile-2

REM --- Akun 3 (port 9224) -- hapus REM untuk mengaktifkan ---
REM call "%~dp0start-vivaldi-debug.bat" 9224 .vivaldi-profile-3

REM --- Shopee Work (port 9226) — pakai profil Default di AppData ---
start "" "C:\Users\amirp\AppData\Local\Vivaldi\Application\vivaldi.exe" --remote-debugging-port=9226 --profile-directory="Default" "https://seller.shopee.co.id/"

echo.
echo Semua akun sudah diluncurkan. Login sekali per jendela bila perlu.
echo.
