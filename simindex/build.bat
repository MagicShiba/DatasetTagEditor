@echo off
rem ==================================================
rem  simindex build script (MSVC, static link)
rem  Output: simindex\simindex.exe
rem
rem  NOTE: this file must stay ASCII-only (cmd reads it in OEM codepage).
rem  It does NOT call vcvars64.bat on purpose: that script depends on
rem  reg.exe / vswhere and can fail in restricted environments. Instead we
rem  locate the MSVC toolset and Windows SDK with plain directory globs.
rem ==================================================
setlocal enabledelayedexpansion
cd /d "%~dp0"

rem Optional first argument = output exe name (default simindex.exe).
rem Needed when the app is running and simindex.exe is locked by the live process.
set "OUT=%~1"
if "%OUT%"=="" set "OUT=simindex.exe"

set "VCDIR="
for /d %%d in ("C:\Program Files\Microsoft Visual Studio\18\Insiders\VC\Tools\MSVC\*") do set "VCDIR=%%~fd"
if not defined VCDIR for /d %%d in ("C:\Program Files\Microsoft Visual Studio\2022\*\VC\Tools\MSVC\*") do set "VCDIR=%%~fd"
if not defined VCDIR for /d %%d in ("C:\Program Files (x86)\Microsoft Visual Studio\2022\*\VC\Tools\MSVC\*") do set "VCDIR=%%~fd"
if not defined VCDIR (
    echo [ERROR] MSVC toolset not found. Install "Desktop development with C++".
    exit /b 1
)

set "SDKINC="
for /d %%d in ("C:\Program Files (x86)\Windows Kits\10\Include\10.*") do set "SDKINC=%%~fd"
if not defined SDKINC (
    echo [ERROR] Windows SDK not found.
    exit /b 1
)
set "SDKLIB=%SDKINC:\Include\=\Lib\%"

set "PATH=%VCDIR%\bin\Hostx64\x64;%PATH%"
set "INCLUDE=%VCDIR%\include;%SDKINC%\ucrt;%SDKINC%\shared;%SDKINC%\um;%SDKINC%\winrt"
set "LIB=%VCDIR%\lib\x64;%SDKLIB%\ucrt\x64;%SDKLIB%\um\x64"

if not exist obj mkdir obj

cl /nologo /std:c++20 /O2 /EHsc /W3 /utf-8 /MT /DUNICODE /D_UNICODE /D_CRT_SECURE_NO_WARNINGS ^
   src\util.cpp src\json.cpp src\store.cpp src\imagehash.cpp src\cluster.cpp ^
   src\pipeline.cpp src\server.cpp src\main.cpp ^
   /Fe:%OUT% /Fo:obj\ /link ws2_32.lib ole32.lib windowscodecs.lib
if errorlevel 1 (
    echo [ERROR] compile failed
    exit /b 1
)

del /q obj\*.obj 2>nul
echo.
echo Build OK: %~dp0%OUT%
exit /b 0
