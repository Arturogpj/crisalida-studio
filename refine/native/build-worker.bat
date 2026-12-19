@echo off
rem Build Morpho's NGX worker (morpho-ngx-worker.exe) from our own source.
rem Usage:  build-worker.bat [SDK folder]
rem The SDK folder holds NVIDIA's public DLSS SDK headers and static library, laid out as
rem   include\nvsdk_ngx*.h   and   lib\nvsdk_ngx_s.lib
rem (Morpho's own copy lives in %USERPROFILE%\.crisalida\refine\ve\sdk, taken from github.com/NVIDIA/DLSS).
rem Nothing is downloaded by this script, and no NVIDIA file is put next to the program.
setlocal
set "SDK=%~1"
if "%SDK%"=="" set "SDK=%DLSS_SDK%"
if "%SDK%"=="" set "SDK=%USERPROFILE%\.crisalida\refine\ve\sdk"
if not exist "%SDK%\include\nvsdk_ngx.h" (
  echo That folder has no include\nvsdk_ngx.h: "%SDK%"
  exit /b 2
)
set "LIB_FILE=%SDK%\lib\nvsdk_ngx_s.lib"
if not exist "%LIB_FILE%" set "LIB_FILE=%SDK%\lib\Windows_x86_64\x64\nvsdk_ngx_s.lib"
if not exist "%LIB_FILE%" (
  echo NVIDIA's nvsdk_ngx_s.lib is missing in "%SDK%".
  exit /b 2
)
set "VCVARS="
for %%V in (
  "C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
  "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat"
  "C:\Program Files\Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat"
  "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"
) do if exist %%V set "VCVARS=%%~V"
if "%VCVARS%"=="" (
  echo No Visual Studio vcvars64.bat was found. Install Visual Studio Build Tools with MSVC x64 first.
  exit /b 2
)
call "%VCVARS%" >nul
if errorlevel 1 exit /b %errorlevel%
set "BUILD=%TEMP%\morpho-ngx-build"
if not exist "%BUILD%" mkdir "%BUILD%"
set "OUT=%~dp0morpho-ngx-worker.exe"
cl /nologo /std:c++17 /EHsc /O2 /MT /W3 /D_CRT_SECURE_NO_WARNINGS /I "%SDK%\include" "%~dp0morpho-ngx-worker.cpp" ^
  /Fe"%OUT%" /Fo"%BUILD%\\" /link "%LIB_FILE%" d3d12.lib dxgi.lib advapi32.lib version.lib shell32.lib user32.lib
if errorlevel 1 exit /b %errorlevel%
echo Built: %OUT%
exit /b 0
