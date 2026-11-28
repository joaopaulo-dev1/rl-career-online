@echo off
chcp 65001 >nul
rem Inicia o servidor online neste PC, aberto só na rede do Radmin VPN.
rem Os amigos entram na mesma rede do Radmin e usam http://SEU-IP-RADMIN:8787 na aba Online.
rem Contas e clubes ficam em %APPDATA%\rl-career-online-server (não somem ao fechar).

set "RADMIN_IP="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 -InterfaceAlias 'Radmin VPN' -ErrorAction SilentlyContinue | Select-Object -First 1).IPAddress"`) do set "RADMIN_IP=%%i"
if "%RADMIN_IP%"=="" (
  echo Radmin VPN não encontrado ou desligado. Abra o Radmin VPN e tente de novo.
  pause
  exit /b 1
)

set "HOST=%RADMIN_IP%"
set "PORT=8787"
set "DATA_DIR=%APPDATA%\rl-career-online-server"
if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"

echo Endereço do servidor (para a aba Online): http://%RADMIN_IP%:%PORT%
echo Deixe esta janela aberta enquanto jogam.
node "%~dp0server.js"
pause
