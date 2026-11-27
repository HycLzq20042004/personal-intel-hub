@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 个人情报中心 (Personal Intelligence Center)...
node scripts/launch-browser.mjs
if errorlevel 1 (
  echo.
  echo 启动失败，请确认已安装 Node.js 24+。
  pause
)
