Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""C:\Claude\agent-workbench\scripts\workbench-supervisor.ps1""", 0, False
