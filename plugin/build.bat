@echo off
rem Builds RLCareerOnline.dll (the online seat plugin) with the MSVC Build Tools and the
rem BakkesMod SDK that BakkesMod installs, with the SDK's own ImGui (imgui_bm.zip) for the
rem window in the game. The DLL goes to ..\client\online\.
setlocal
set "VCVARS=%ProgramFiles(x86)%\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
if not exist "%VCVARS%" set "VCVARS=%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat"
call "%VCVARS%" >nul || exit /b 1
set "SDK=%APPDATA%\bakkesmod\bakkesmod\bakkesmodsdk"
set "OUT=%~dp0..\client\online"
set "OBJ=%~dp0obj"
if not exist "%OBJ%" mkdir "%OBJ%"
if not exist "%OBJ%\imgui\imgui.cpp" powershell -NoProfile -Command "Expand-Archive -Force -LiteralPath '%SDK%\imgui_bm.zip' -DestinationPath '%OBJ%'" || exit /b 1
cl /nologo /std:c++17 /O2 /EHsc /MD /LD /W3 /DNDEBUG /DWIN32_LEAN_AND_MEAN ^
  /I"%SDK%\include" /I"%OBJ%" /Fo"%OBJ%\\" "%~dp0RLCareerOnline.cpp" ^
  "%OBJ%\imgui\imgui.cpp" "%OBJ%\imgui\imgui_draw.cpp" "%OBJ%\imgui\imgui_widgets.cpp" ^
  /link /OUT:"%OUT%\RLCareerOnline.dll" /IMPLIB:"%OBJ%\RLCareerOnline.lib" "%SDK%\lib\pluginsdk.lib" ws2_32.lib || exit /b 1
del "%OUT%\RLCareerOnline.exp" 2>nul
echo Built %OUT%\RLCareerOnline.dll
