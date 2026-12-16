@echo off
title Skyfall Royale - Add Ads
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0add-ads.ps1"
pause
