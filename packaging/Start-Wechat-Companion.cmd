@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
"%~dp0runtime\node.exe" "%~dp0companion\server.mjs" %*
if errorlevel 1 pause
