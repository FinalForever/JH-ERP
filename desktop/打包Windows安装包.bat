@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion
title JH-ERP - Windows Builder

echo ============================================================
echo   JH-ERP Windows Desktop Builder (NSIS + Portable)
echo   Mirror: npmmirror.com
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 20 LTS first.
  pause
  exit /b 1
)

cd /d "%~dp0"

set "npm_config_registry=https://registry.npmmirror.com"
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"

echo [1/2] Installing locked desktop dependencies via npmmirror (npm ci, integrity-checked)...
if not exist package-lock.json (
  echo [ERROR] package-lock.json missing. Refusing unlocked install.
  pause
  exit /b 1
)
if defined electron_use_remote_checksums set "electron_use_remote_checksums="
if defined npm_config_electron_use_remote_checksums set "npm_config_electron_use_remote_checksums="
call npm ci --no-audit --no-fund
if errorlevel 1 (
  echo [ERROR] npm ci failed.
  pause
  exit /b 1
)

echo.
echo [2/2] Building Windows x64 installer and portable exe...
call npm run build:win
if errorlevel 1 (
  echo [ERROR] Build failed. Check logs above.
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   Build Success! Output folder: %~dp0dist
echo ============================================================
explorer "%~dp0dist"
pause
exit /b 0
