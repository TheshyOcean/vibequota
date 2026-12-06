@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ============================================================
echo   VibeQuota - 多 Agent 额度看板与全自动同步启动器 (Windows)
echo ============================================================

set "PYTHON_BIN=python"
if exist ".venv\Scripts\python.exe" (
    set "PYTHON_BIN=.venv\Scripts\python.exe"
)

where %PYTHON_BIN% >nul 2>nul
if errorlevel 1 (
    echo [错误] 未找到 Python，请先安装 Python 3.9+ 并勾选 Add Python to PATH。
    pause
    exit /b 1
)

if not exist ".venv" (
    echo [提示] 正在创建虚拟环境 .venv 并安装依赖...
    python -m venv .venv
    set "PYTHON_BIN=.venv\Scripts\python.exe"
    .venv\Scripts\python.exe -m pip install --upgrade pip >nul 2>nul
    .venv\Scripts\python.exe -m pip install -r requirements.txt
    echo [提示] 正在安装 Playwright Chromium 内核...
    .venv\Scripts\python.exe -m playwright install chromium
)

if not exist "browser_profile" (
    echo.
    echo [首次使用] 尚未检测到 browser_profile 登录态目录。
    set /p choice=是否现在打开浏览器登录 ChatGPT / Claude / Gemini 账号？[Y/n]: 
    if /i "%choice%"=="" (
        %PYTHON_BIN% desktop_sync_server.py --login
    ) else if /i "%choice%"=="Y" (
        %PYTHON_BIN% desktop_sync_server.py --login
    )
)

echo.
echo [启动] 正在启动 VibeQuota 本地同步服务 (http://127.0.0.1:8787/)...
%PYTHON_BIN% desktop_sync_server.py --open
pause
