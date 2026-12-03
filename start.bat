@echo off
setlocal EnableDelayedExpansion
title MCP Developer Server
cd /d "%~dp0"

set "NEED_NODE=0"
where node >nul 2>&1
if errorlevel 1 (
    set "NEED_NODE=1"
) else (
    for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set "NODE_MAJOR=%%v"
    if !NODE_MAJOR! LSS 22 (
        echo [Setup] Found Node.js v!NODE_MAJOR!, but v22+ is required for the HTTPS tunnel.
        set "NEED_NODE=1"
    )
)

if "!NEED_NODE!"=="1" (
    echo [Setup] Installing Node.js LTS automatically...
    where winget >nul 2>&1
    if errorlevel 1 (
        echo [Error] Node.js 22+ is required and winget was not found.
        echo Please download Node.js LTS from https://nodejs.org/ and re-run start.bat.
        pause
        exit /b 1
    )
    winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
    set "PATH=C:\Program Files\nodejs;%LOCALAPPDATA%\Programs\nodejs;%PATH%"
    where node >nul 2>&1
    if errorlevel 1 (
        echo [Setup] Node.js installed. Please close and re-open this window, then run start.bat again.
        pause
        exit /b 1
    )
)

if not exist "node_modules\@modelcontextprotocol\sdk" (
    echo [Setup] Installing dependencies...
    call npm install --no-audit --no-fund
    if errorlevel 1 (
        echo [Error] npm install failed.
        pause
        exit /b 1
    )
)

node start.js %*
pause
