@echo off
chcp 65001 >nul
setlocal
rem Adiciona o Modo Online ao RL Career Hub (faz backup do original antes).
rem O Hub pode estar em qualquer pasta: achar-hub.ps1 procura pelo instalador, atalhos e pastas comuns.

if not exist "%~dp0patch.js" goto :notExtracted

set "HUB="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0achar-hub.ps1" 2^>nul`) do if exist "%%i" set "HUB=%%i"
if defined HUB goto :run

echo Não achei o RL Career Hub neste PC.
echo Arraste o arquivo "RL Career Hub.exe" para esta janela e aperte Enter.
echo Para achar: botão direito no atalho do Hub, "Abrir local do arquivo".
set /p "HUB=> "
if not defined HUB goto :notFound
set "HUB=%HUB:"=%"

:run
if not exist "%HUB%" goto :notFound
for %%f in ("%HUB%") do if not exist "%%~dpfresources\app.asar" goto :notFound
echo Hub: "%HUB%"
echo.
if exist "%~dp0resultado.txt" del "%~dp0resultado.txt"
set ELECTRON_RUN_AS_NODE=1
"%HUB%" "%~dp0patch.js" apply
if exist "%~dp0resultado.txt" (type "%~dp0resultado.txt") else echo O Hub não respondeu. Feche o RL Career Hub (inclusive na bandeja) e tente de novo.
pause
exit /b 0

:notExtracted
echo Extraia o zip primeiro: botão direito no .zip, "Extrair tudo".
echo Depois rode o Aplicar-Online.bat de dentro da pasta extraída.
pause
exit /b 1

:notFound
echo Não achei o RL Career Hub.exe nesse caminho.
pause
exit /b 1
