@echo off
cd /d "%~dp0"
rem Ako je .venv napravljen s Pythonom koji vise ne postoji, napravi ga ponovno
if exist .venv\Scripts\python.exe (
  .venv\Scripts\python.exe -c "import sys" >nul 2>&1 || (
    echo Virtualno okruzenje je neispravno, radim novo...
    rmdir /s /q .venv
  )
)
if not exist .venv (
  py -3.13 -m venv .venv || py -m venv .venv || (
    echo Python nije pronaden. Instalirajte ga: winget install Python.Python.3.13
    pause
    exit /b 1
  )
)
.venv\Scripts\python -m pip install -q -r requirements.txt
if not exist data\alerts.json echo [] > data\alerts.json
.venv\Scripts\python -m app.main
pause
