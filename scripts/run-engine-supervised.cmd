@echo off
cd /d C:\Claude\agent-workbench
if not exist logs mkdir logs
node --env-file-if-exists=workbench.env src\server.js >> logs\server-direct.log 2>&1
set EXIT_CODE=%ERRORLEVEL%
echo %DATE% %TIME% EXIT_CODE=%EXIT_CODE%> logs\server-last-exit.txt
