' Run a command with no console window.
' Usage: lane-hidden.vbs <exe> <script> <args> <logPath>
' Scheduled tasks that call cmd.exe directly flash a console window every time
' they fire; wscript with Run(..., 0, ...) does not.
Set sh = CreateObject("WScript.Shell")
exe = WScript.Arguments(0)
script = WScript.Arguments(1)
extra = WScript.Arguments(2)
logPath = WScript.Arguments(3)
Q = Chr(34)
' The redirect lives in lane-run.cmd, not here: building cmd /c "..." >> log
' inside VBScript needs three levels of quoting and, when it is wrong, the task
' reports success while no log file is ever created (observed 2026-12-08).
runner = Q & Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\")) & "lane-run.cmd" & Q
cmdline = runner & " " & Q & exe & Q & " " & Q & script & Q & " " & Q & extra & Q & " " & Q & logPath & Q
sh.Run cmdline, 0, False
