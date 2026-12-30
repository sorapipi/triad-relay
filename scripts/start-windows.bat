@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0.." || exit /b 1

rem The VBS wrapper supplies a hidden console. Keep Node in that console.
set "SILENT="
set "NO_OPEN="
if /i "%~1"=="--silent" set "SILENT=1"
if /i "%~1"=="--startup" (
  set "SILENT=1"
  set "NO_OPEN=1"
)

where node >nul 2>&1
if errorlevel 1 goto :neednode
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 goto :neednode

if not exist "config.json" (
  echo 未找到 config.json。请在项目根目录执行以下命令：
  echo   copy config.example.json config.json
  echo 填好各项目的 reportsDir 后，再次运行本脚本。
  goto :failed
)

node bin\triad-relay.mjs --check-config --config config.json
if errorlevel 1 goto :failed

rem Only a validated integer may be substituted into a command or URL.
set "PORT="
for /f "delims=" %%P in ('node -e "const s=require('fs').readFileSync('config.json','utf8').replace(/^\uFEFF/,'');const p=JSON.parse(s).server?.port ?? 4173;if(Number.isInteger(p) && p>=0 && p<=65535)console.log(p)"') do set "PORT=%%P"
if not defined PORT goto :failed
if "%PORT%"=="0" (
  if defined SILENT goto :needport
  goto :dynamic
)
call :health 0
if not errorlevel 1 goto :open
if defined SILENT (
  start "triad-relay" /b node bin\triad-relay.mjs --config config.json --no-open
) else (
  start "triad-relay" node bin\triad-relay.mjs --config config.json --no-open
)
goto :wait

:dynamic
rem Ask the OS for a free loopback port and pass it explicitly to the CLI.
set "PORT="
for /f "delims=" %%P in ('node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"') do set "PORT=%%P"
if not defined PORT goto :failed
start "triad-relay" node bin\triad-relay.mjs --config config.json --no-open --port %PORT%

:wait
call :health 10000
if not errorlevel 1 goto :open
echo 服务未在 10 秒内就绪。请检查 triad-relay 窗口中的错误和端口占用。
goto :failed

:open
if defined NO_OPEN exit /b 0
set "URL=http://127.0.0.1:%PORT%"
for %%B in ("Microsoft\Edge\Application\msedge.exe" "Google\Chrome\Application\chrome.exe") do (
  for %%D in ("%ProgramFiles(x86)%" "%ProgramFiles%" "%ProgramW6432%" "%LOCALAPPDATA%") do (
    if not "%%~D"=="" if exist "%%~D\%%~B" (
      start "" "%%~D\%%~B" "--app=%URL%"
      if not errorlevel 1 exit /b 0
    )
  )
)
start "" "%URL%"
if errorlevel 1 goto :failed
exit /b 0

:health
node -e "const http=require('http');const port=Number(process.argv[1]);const wait=Number(process.argv[2]);setTimeout(()=>process.exit(1),wait || 1000);function probe(){const req=http.get({host:'127.0.0.1',port,path:'/api/health',agent:false},res=>{let s='';res.on('data',chunk=>{if(s.length<65536)s+=chunk});res.on('end',()=>{try{const h=JSON.parse(s);if(res.statusCode===200 && h.ok===true && h.host==='127.0.0.1' && h.port===port && Array.isArray(h.projects))process.exit(0)}catch{}process.exit(1)})});req.setTimeout(700,()=>req.destroy(new Error()));req.on('error',()=>wait ? setTimeout(probe,250) : process.exit(1))}probe()" %PORT% %1
exit /b %errorlevel%

:neednode
echo 请安装 Node.js 18 或更高版本，并确认 node 已加入 PATH。
goto :failed
:needport
echo 静默启动需要固定端口，请将 server.port 设为 1024 到 65535 之间的整数。
:failed
if defined SILENT exit /b 1
pause
exit /b 1
