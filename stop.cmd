@echo off
node "%~dp0bin\agent-collab.mjs" stop
if errorlevel 1 (
  pause
  exit /b 1
)
