@echo off
node "%~dp0bin\agent-collab.mjs" run
if errorlevel 1 (
  pause
  exit /b 1
)
