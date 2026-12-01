@echo off
chcp 65001 >nul
node "%~dp0scripts\stop-server.mjs" %*
if errorlevel 1 pause
