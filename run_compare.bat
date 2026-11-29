@echo off
title AutoTread - Comparative Backtest
cd /d "%~dp0"
echo ===================================================================
echo   AutoTread Comparative Backtest (vs MA-Crossover vs Buy-and-Hold)
echo ===================================================================
echo Fetching latest candles and computing strategy performance...
echo.
npm run compare
echo.
echo ===================================================================
echo   Finished! Latest report saved to D:\AutoTread_data\compare_report.json
echo ===================================================================
pause
