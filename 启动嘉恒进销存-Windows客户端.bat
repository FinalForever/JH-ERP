@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title 启动嘉恒进销存 Windows 客户端

set "CONF=%~dp0erp-server-url.txt"
set "ERP_URL="
setlocal EnableDelayedExpansion

if exist "!CONF!" (
  set /p "ERP_URL="<"!CONF!"
)

:: 校验已保存地址是否以 http:// 或 https:// 开头，自动丢弃旧的坏配置（如“ECHO 处于关闭状态。”）
call :validate_url
if errorlevel 1 (
  if exist "!CONF!" (
    echo [提示] 检测到旧配置文件地址无效，已自动清除并重新引导输入。
    del /f /q "!CONF!" >nul 2>nul
  )
  set "ERP_URL="
)

:ask_url
if "!ERP_URL!"=="" (
  echo.
  echo ============================================================
  echo   嘉恒进销存 Windows 客户端 - 首次连接引导
  echo ============================================================
  echo 请输入您的服务器访问地址：
  echo   公网 HTTPS 示例：https://erp.yourdomain.com
  echo   局域网 HTTP 示例：http://192.168.1.88:3000
  echo   （注意：局域网用 http:// 访问时，本机 IP 必须在超管「平台运行与备份设置」的 HTTP 允许网段白名单内）
  echo.
  set /p "ERP_URL=请输入地址后回车："
  call :validate_url
  if errorlevel 1 (
    echo [错误] 地址格式无效！必须以 http:// 或 https:// 开头，且不能包含空格。
    set "ERP_URL="
    goto :ask_url
  )
  >"!CONF!" echo(!ERP_URL!
)

echo 正在连接：!ERP_URL!

:: 优先使用 Windows 10/11 自带 Microsoft Edge 应用模式（无地址栏独立窗口）
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app="!ERP_URL!" --window-size=1366,840
  exit /b 0
)
if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" --app="!ERP_URL!" --window-size=1366,840
  exit /b 0
)
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app="!ERP_URL!" --window-size=1366,840
  exit /b 0
)

start "" "!ERP_URL!"
exit /b 0

:validate_url
setlocal DisableDelayedExpansion
if not defined ERP_URL exit /b 1
set "ERP_URL" | findstr /b /c:"ERP_URL=" | findstr /i /r /c:"^ERP_URL=http://..*$" /c:"^ERP_URL=https://..*$" >nul || exit /b 1
set "ERP_URL" | findstr /b /c:"ERP_URL=" | findstr /r /c:"&" /c:"|" /c:"<" /c:">" /c:"\^" /c:"!" /c:" " /c:"	" >nul && exit /b 1
set "ERP_URL" | findstr /b /c:"ERP_URL=" | findstr /r /c:"^ERP_URL=[A-Za-z0-9:/._?#@=+~;,-]*$" >nul || exit /b 1
exit /b 0
