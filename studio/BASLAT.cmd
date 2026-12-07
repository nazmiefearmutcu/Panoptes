@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0.."
if errorlevel 1 exit /b 1
where uv.exe >nul 2>nul
if errorlevel 1 (
  echo Panoptes için uv gerekli. Kurulum: https://docs.astral.sh/uv/getting-started/installation/
  popd
  pause
  exit /b 1
)
if not exist "studio\dist\index.html" (
  echo Ön yüz hazır değil. studio klasöründe npm ci ve npm run build çalıştırın.
  popd
  pause
  exit /b 1
)
uv run --frozen --no-dev python studio\server.py --open %*
set "STUDIO_EXIT=%ERRORLEVEL%"
popd
if not "%STUDIO_EXIT%"=="0" pause
exit /b %STUDIO_EXIT%
