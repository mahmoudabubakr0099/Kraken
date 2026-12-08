' Run a command with no console window.
' Usage: lane-hidden.vbs <exe> <script> <args> <logPath>
' Scheduled tasks that call cmd.exe directly flash a console window every time
' they fire; wscript with Run(..., 0, ...) does not.
Set sh = CreateObject("WScript.Shell")
exe = WScript.Arguments(0)
script = WScript.Arguments(1)
extra = WScript.Arguments(2)
logPath = WScript.Arguments(3)
cmd = Chr(34) & exe & Chr(34) & " " & Chr(34) & script & Chr(34)
If Len(extra) > 0 Then cmd = cmd & " " & extra
cmd = "cmd /c " & cmd & " >> " & Chr(34) & logPath & Chr(34) & " 2>&1"
sh.Run cmd, 0, False
