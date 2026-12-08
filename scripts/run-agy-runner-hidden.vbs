Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""C:\Claude\agent-workbench\scripts\agy-session1-runner.ps1""", 0, False
