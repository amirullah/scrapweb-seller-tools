@echo off
chcp 65001 >nul
title ScrapWeb - Vivaldi Debug

REM ============================================================
REM  Menjalankan Vivaldi dengan "remote debugging" memakai
REM  profil khusus untuk ScrapWeb.
REM
REM  PEMAKAIAN:
REM    start-vivaldi-debug.bat                  -> port 9222, profil .vivaldi-profile  (default)
REM    start-vivaldi-debug.bat 9223 .vivaldi-profile-2   -> akun ke-2 (login berbeda)
REM
REM  ATURAN MUTLAK multi-akun:
REM    Tiap akun WAJIB punya PORT berbeda DAN nama profil berbeda.
REM    Bila profil sama, Vivaldi mengabaikan port debug kedua (diam-diam).
REM
REM  Jendela Vivaldi yang terbuka dipakai aplikasi untuk membaca data.
REM  CUKUP LOGIN SEKALI per profil -- sesi tersimpan untuk seterusnya.
REM ============================================================

set "VIVALDI=C:\Users\amirp\AppData\Local\Vivaldi\Application\vivaldi.exe"

REM Argumen 1 = PORT (default 9222), argumen 2 = NAMA PROFIL (default .vivaldi-profile)
set "PORT=%~1"
if not defined PORT set "PORT=9222"
set "PROFILE_ARG=%~2"
if not defined PROFILE_ARG set "PROFILE_ARG=.vivaldi-profile"
REM Path profil dibuat ABSOLUT relatif ke folder .bat (wajib di Windows)
set "PROFILE=%~dp0%PROFILE_ARG%"

REM Argumen 3 = URL awal (default Tokopedia Seller)
set "START_URL=%~3"
if not defined START_URL set "START_URL=https://seller-id.tokopedia.com/"

if not exist "%VIVALDI%" (
  echo [ERROR] Vivaldi tidak ditemukan di:
  echo         %VIVALDI%
  echo Silakan perbaiki path-nya di file start-vivaldi-debug.bat
  pause
  exit /b 1
)

echo.
echo  Membuka Vivaldi mode debug (port %PORT%)...
echo  Profil khusus : %PROFILE%
echo.

start "" "%VIVALDI%" --remote-debugging-port=%PORT% --user-data-dir="%PROFILE%" --no-first-run --no-default-browser-check "%START_URL%"

echo  ------------------------------------------------------------
echo   Jika ini PERTAMA KALI untuk profil ini: login dulu ke
echo   Tokopedia Seller di jendela Vivaldi yang baru terbuka.
echo.
echo   Setelah login, BIARKAN jendela Vivaldi tetap terbuka,
echo   lalu buka aplikasi di http://localhost:3000
echo  ------------------------------------------------------------
echo.
echo  (Jendela ini boleh ditutup. Vivaldi tetap berjalan.)
echo.
pause
