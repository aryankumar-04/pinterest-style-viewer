@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo Creating virtual environment...
    py -3 -m venv .venv >nul 2>&1
    if errorlevel 1 (
        python -m venv .venv
        if errorlevel 1 (
            echo Failed to create .venv. Make sure Python 3 is installed and on PATH.
            pause
            exit /b 1
        )
    )
    echo Installing dependencies...
    ".venv\Scripts\python.exe" -m pip install --upgrade pip
    ".venv\Scripts\python.exe" -m pip install -r requirements.txt
    if errorlevel 1 (
        echo Failed to install requirements.
        pause
        exit /b 1
    )
) else (
    ".venv\Scripts\python.exe" -c "import importlib.util, sys; pkgs = ['fastapi','uvicorn','sentence_transformers','torch','cv2','PIL','psutil','numpy']; sys.exit(0 if all(importlib.util.find_spec(p) for p in pkgs) else 1)" >nul 2>&1
    if errorlevel 1 (
        echo Installing missing dependencies...
        ".venv\Scripts\python.exe" -m pip install -r requirements.txt
        if errorlevel 1 (
            echo Failed to install requirements.
            pause
            exit /b 1
        )
    )
)

echo Starting Mosaic search helper server...
".venv\Scripts\python.exe" run.py
if errorlevel 1 (
    echo Server exited with an error.
    pause
    exit /b 1
)
