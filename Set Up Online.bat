@echo off
title Skyfall Royale - Online Setup
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup-online.ps1"
