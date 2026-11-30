@echo off
title Skyfall Royale - Connect Domain
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0connect-domain.ps1"
